import { darwinAction, darwinGuard, darwinPipe, darwinQueue, darwinReadSignal, darwinSignals } from './llvm-darwin.js';
import { childRuntime, launchRuntime } from './llvm-process.js';
import { allocator, debugTrace, dropBuffer, printString, references, testOutput } from './llvm-heap.js';
import { CompilerError, Flags, slotCapacityLimit, isNativeHandle } from './frontend.js';
import {
	astDispatchArms,
	hasHandle,
	inlinePipeOrder,
	recordFields,
	resourceResults,
	type AstContext,
	type AstNode,
	type AstNodeMap,
	type CheckedAstType,
	type CheckedBody,
	type CheckedCall,
	type CheckedProgram,
	type NumericConversionRange,
	type NumericOperationFacts,
} from './ast.js';

declare class TextEncoder {
	encode(input: string): Uint8Array;
}

interface CheckedSymbol {
	readonly kind: string;
	readonly name?: string;
	readonly flags: Flags;
	readonly type?: CheckedAstType;
	readonly value?: unknown;
	readonly ownership?: string;
}

interface LlvmAstContext extends AstContext {
	symbol: CheckedSymbol;
	variable: CheckedSymbol;
	function: CheckedSymbol & {
		readonly returnType?: CheckedAstType;
		readonly emissionType?: CheckedAstType;
		readonly typeParams?: readonly unknown[];
	};
}

type ResourceHost = keyof typeof resourceResults;
type Acquisition = { [K in ResourceHost]: typeof resourceResults[K] extends 'union' ? K : never }[ResourceHost];

function isAcquisition(name: ResourceHost): name is Acquisition {
	return resourceResults[name] === 'union';
}

type CheckedNode = AstNode<LlvmAstContext>;
type Integer = 'i8' | 'u8' | 'i16' | 'u16' | 'i32' | 'u32' | 'i64' | 'u64';
type Float = 'float' | 'double';
type Scalar = Integer | Float | 'i1' | 'ptr';
const float32x4 = '<4 x float>';
const uint8x16 = '<16 x i8>';
type Vector = typeof float32x4 | typeof uint8x16;
type Representation = Scalar | Vector | 'i128';

function isVector(type: Representation): type is Vector {
	return type === float32x4 || type === uint8x16;
}

function vectorType(elem: CheckedAstType | undefined) {
	const type = scalar(elem);
	return type === 'float' ? float32x4 : type === 'u8' ? uint8x16 : undefined;
}

type Variant = { type: Representation; character?: true; heap?: CheckedAstType };
type Shape = Variant & { view?: boolean; variants?: readonly Variant[] };
type Value = Shape & { data?: string; extent?: string; operand: string; tag?: string; slots?: string[] };
type Function<Context extends LlvmAstContext> = {
	name: string;
	frame?: { name: string; line: number };
	result: Shape | 'void';
	parameters: readonly (readonly [CheckedSymbol | undefined, Shape | undefined])[];
	body: readonly AstNode<Context>[];
	facts?: CheckedBody<AstNode<Context>>;
	ownedParameters?: readonly boolean[];
	stream?: 'many' | 'optional';
	input?: true;
};

const arithmetic = { '+': 'add', '-': 'sub', '*': 'mul', '/': 'div', '%': 'rem' } as const;
const bitwise = { '&': 'and', '|': 'or', '^': 'xor', '<:': 'shl', ':>': 'ashr' } as const;
const comparisons = { '==': 'eq', '!=': 'ne', '<': 'lt', '>': 'gt', '<=': 'le', '>=': 'ge' } as const;
const scalarVariants: readonly Representation[] = ['i1', 'i8', 'u8', 'i16', 'u16', 'i32', 'u32', 'i64', 'u64', 'float', 'double'];

function variantKey(variant: Variant): string {
	if (variant.character) return 'char';
	if (variant.type !== 'ptr') return variant.type;
	return heapKey(variant.heap);
}

function heapKey(type: CheckedAstType | undefined): string {
	switch (type?.family) {
		case 'buffer': return `buffer:${type.name}<${heapKey(type.elem)}>`;
		case 'data': return `data:${type.name}`;
		case 'literal': case 'string': case undefined: return 'string';
		default: return `${type?.family}:${type?.name}`;
	}
}

function hasHeap(shape: Shape): boolean {
	return shape.type === 'ptr' || (shape.variants?.some(variant => variant.type === 'ptr') ?? false);
}

function hasResource(shape: Shape): boolean {
	return hasHandle(shape.heap) || !!shape.variants?.some(v => hasHandle(v.heap));
}

const floatIntrinsics = new Map([
	['sqrt', 'sqrt'], ['abs', 'fabs'], ['floor', 'floor'], ['ceil', 'ceil'], ['trunc', 'trunc'],
	['nearest', 'nearbyint'], ['copysign', 'copysign'],
]);

function unsupported(node: CheckedNode): never {
	throw new CompilerError(`LLVM target does not support ${node.kind} here`, node);
}

function scalar(type: CheckedAstType | undefined): Scalar | undefined {
	if (type?.kind !== 'type') return undefined;
	const { family, size } = type;
	if (family === 'bool') return 'i1';
	if (family === 'char') return 'u32';
	if (family === 'data') return 'ptr';
	if (family === 'string' || family === 'buffer' || (family === 'literal' && typeof type.value === 'string')) return 'ptr';
	if (family === 'float') return size === 4 ? 'float' : size === 8 ? 'double' : undefined;
	if (family === 'int' || family === 'uint') {
		const unsigned = family === 'uint';
		switch (size) {
			case 1: return unsigned ? 'u8' : 'i8';
			case 2: return unsigned ? 'u16' : 'i16';
			case 4: return unsigned ? 'u32' : 'i32';
			case 8: return unsigned ? 'u64' : 'i64';
			case undefined: return undefined;
		}
	}
}

function plainVariant(type: CheckedAstType | undefined): Variant | undefined {
	const plain = type?.family === 'vector' ? vectorType(type.elem) : scalar(type);
	if (plain) return { type: plain, character: type?.family === 'char' ? true : undefined, heap: plain === 'ptr' ? type : undefined };
}

function abiShape(type: CheckedAstType | undefined): Shape | undefined {
	const plain = plainVariant(type);
	if (plain) return plain;
	if (type?.family !== 'union' || !Array.isArray(type.members)) return;
	const members: readonly CheckedAstType[] = type.members;
	const variants = new Map<string, Variant>();
	for (const member of members) {
		if (member.family === 'void') continue;
		const value = plainVariant(member);
		if (!value) return;
		variants.set(variantKey(value), value);
	}
	if (variants.size > 1) return {
		type: variants.has(float32x4) || variants.has(uint8x16) ? 'i128' : 'u64', variants: [...variants.values()],
	};
	return variants.values().next().value;
}

function shape(type: CheckedAstType | undefined, node: CheckedNode): Shape {
	return abiShape(type) ?? unsupported(node);
}

function isStringRead(bound: CheckedCall<unknown>): boolean {
	return bound.intrinsic?.name === 'get' && bound.intrinsic.parameters?.[0]?.type?.family === 'string';
}

function slotShape(type: CheckedAstType | undefined, bound: CheckedCall<unknown>, node: CheckedNode): Shape {
	if (type?.family === 'buffer') return shape(type.elem, node);
	if (isStringRead(bound)) return shape(bound.intrinsic?.returnType, node);
	return unsupported(node);
}

function isFloat(type: Representation): type is Float {
	return type === 'float' || type === 'double';
}

function numericIntrinsic(type: Scalar, operation: string): string | undefined {
	if (isFloat(type)) return floatIntrinsics.get(operation);
	if (operation === 'min' || operation === 'max')
		return `${isUnsigned(type) ? 'u' : 's'}${operation}`;
}

function isUnsigned(type: Representation): boolean {
	return type.startsWith('u');
}

function irType(type: Representation) {
	if (type === 'i1' || type === 'ptr' || isVector(type) || type === 'i128' || isFloat(type)) return type;
	return type === 'i64' || type === 'u64' ? 'i64' : 'i32';
}

function variantBits(type: Exclude<ReturnType<typeof irType>, 'ptr'>) {
	return type === 'float' ? 'i32' : type === 'double' ? 'i64' : isVector(type) ? 'i128' : type;
}

const viewType = '{ ptr, ptr, i32 }';

function abiType(shape: Shape): string {
	if (shape.view) return shape.variants ? `{ ${irType(shape.type)}, i8, ptr, i32 }` : viewType;
	const type = irType(shape.type);
	return shape.variants ? `{ ${type}, i8 }` : type;
}

function memoryType(shape: Shape): string {
	if (shape.view || shape.variants) return abiType(shape);
	const { type } = shape;
	if (type === 'i8' || type === 'u8') return 'i8';
	if (type === 'i16' || type === 'u16') return 'i16';
	return irType(type);
}

function memberAlignment(type: Shape): string {
	return isVector(type.type) || type.type === 'i128' ? ', align 8' : '';
}

function sizeOf(type: string): string {
	return `ptrtoint (ptr getelementptr (${type}, ptr null, i32 1) to i64)`;
}

function staticHeap(length: number): string {
	return `%gb.heap { i64 -1, ptr null, i32 ${length}, i32 1 }`;
}

function floatConstant(number: number): string {
	const bytes = new DataView(new ArrayBuffer(8));
	bytes.setFloat64(0, number);
	return `0x${bytes.getBigUint64(0).toString(16).padStart(16, '0').toUpperCase()}`;
}

function numberLiteral(node: AstNodeMap<LlvmAstContext>['number']): Value {
	const { value, float } = node;
	if (float) return { type: 'double', operand: floatConstant(Number(value)) };
	if (typeof value === 'number' && !Number.isSafeInteger(value)) return unsupported(node);
	if (value >= -2147483648 && value <= 2147483647)
		return { type: 'i32', operand: String(value) };
	if (value >= -9223372036854775808n && value <= 9223372036854775807n)
		return { type: 'i64', operand: String(value) };
	if (value >= 0 && value <= 18446744073709551615n)
		return { type: 'u64', operand: String(value) };
	return unsupported(node);
}

function legacyFunctionResult(node: AstNodeMap<LlvmAstContext>['fn']): Shape | 'void' {
	const { symbol, typeParameters } = node;
	const emission = symbol.emissionType;
	if (typeParameters?.length || symbol.typeParams?.length ||
		(emission && (!emission.elements || emission.elements.length > 1 || emission.rest)))
		return unsupported(node);
	const type = emission?.elements?.[0] ?? symbol.returnType;
	return type?.family === 'void' || emission?.elements?.length === 0 ? 'void' : shape(type, node);
}

function checkedFunction<Context extends LlvmAstContext>(
	node: AstNodeMap<Context>['fn'],
	name: string,
	instance?: CheckedProgram<Context>['instances'][number],
): Function<Context> {
	const { statements, parameters } = node;
	const signature = instance?.signature;
	if (!statements) return unsupported(node);
	const stream = signature?.cardinality === 'many' ? 'many'
		: signature?.cardinality === 'one' && signature.mayEmitVoid ? 'optional' : undefined;
	const result = signature
		? signature.cardinality === 'zero' || stream === 'many' ? 'void' : shape(signature.result, node)
		: legacyFunctionResult(node);
	return {
		name,
		frame: { name: signature?.name ?? node.symbol.name ?? '?', line: node.line + 1 },
		result,
		parameters: signature?.input ? [[undefined, shape(signature.input, node)]] : (parameters ?? []).map((parameter, index) => {
			if (!signature && (parameter.symbol.ownership === 'var' || parameter.value)) return unsupported(parameter);
			const type = signature?.parameters[index] ?? parameter.symbol.type;
			return [parameter.symbol, signature && type?.kind === 'function' ? undefined : shape(type, parameter)];
		}),
		body: statements,
		facts: instance?.body,
		ownedParameters: signature?.ownedParameters,
		stream,
		input: signature?.input ? true : undefined,
	};
}

export function compileLlvm<Context extends LlvmAstContext>(
	root: Readonly<AstNodeMap<Context>['root']>,
	output?: CheckedSymbol,
	target: 'native' | 'wasm32' = 'native',
	nativeOS?: 'linux' | 'darwin',
	nativeArch?: 'arm64' | 'x64',
): string {
	const { darwin, errno, errnoDeclaration, closeOnExec, pipeRuntime, nonblockingRuntime, enabledResource } = resourcePlatform(target, nativeOS, nativeArch);
	function useQueue() {
		if (darwin) runtime.add(nativeFcntl).add(darwinQueue);
	}
	function useChild() {
		useQueue();
		runtime.add(nativeHandle).add(nativeFcntl).add(errnoDeclaration).add(childRuntime(darwin));
	}
	type Node = AstNode<Context>;
	type Nodes = AstNodeMap<Context>;
	const functions = new Map<CheckedSymbol, Function<Context>>();
	const runtime = new Set<string>();
	const inline = !!root.checked && [root.checked.main, ...root.checked.instances.map(item => item.body)]
		.some(body => body.types.values().some(type => type.storage === 'sparse' && type.elem?.family === 'data'));
	const referenceRuntime = references(inline);
	const entry = root.checked?.entry;
	if (target === 'wasm32' && (entry?.testMode || entry?.exports))
		throw new CompilerError('LLVM Wasm requires a runnable main program', root);
	function usesWindows(body: CheckedBody<Node>) {
		for (const call of body.calls.values()) if (call.intrinsic?.name === 'window') return true;
		for (const stages of body.stages.values()) if (stages.some(stage => stage.intrinsic?.name === 'window')) return true;
		return false;
	}

	function usesWindowCarriers(program?: CheckedProgram<Context>) {
		return program && (usesWindows(program.main) || program.instances.some(instance => usesWindows(instance.body)));
	}

	const windows = usesWindowCarriers(root.checked);
	function carrier(type: Shape): Shape {
		return windows && (type.heap?.family === 'buffer' || type.variants?.some(v => v.heap?.family === 'buffer'))
			? { ...type, view: true } : type;
	}

	const globals = new Map<CheckedSymbol, { name: string; type: Shape }>();
	for (const { definition } of entry?.globals ?? []) {
		const type = carrier(shape(root.checked?.main.types.get(definition.symbol) ?? definition.symbol.type, definition));
		const name = `@gb.global.${globals.size}`;
		globals.set(definition.symbol, { name, type });
		runtime.add(`${name} = internal global ${memoryType(type)} zeroinitializer`);
	}
	const streamEffects = new Set<Function<Context>>();
	let strings: Map<string, string> | undefined;
	let drops: Map<string, string> | undefined;
	let encoder: TextEncoder | undefined;
	let traceFrames: Map<string, string> | undefined;
	let variantTags: Map<string, number> | undefined;

	function variantTag(variant: Variant, node: Node): number {
		const index = !variant.character && variant.type !== 'ptr' ? scalarVariants.indexOf(variant.type) : -1;
		if (index !== -1) return index + 16;
		const key = variantKey(variant);
		const tags = variantTags ??= new Map<string, number>();
		const known = tags.get(key);
		if (known !== undefined) return known;
		const tag = 16 + scalarVariants.length + tags.size;
		if (tag > 255) return unsupported(node);
		tags.set(key, tag);
		return tag;
	}
	const standardOutput = root.checked?.output ?? output;

	const prepared = root.checked?.instances.map((instance, index) => {
		const fn = checkedFunction<Context>(instance.signature.node, `gb.fn.${index}`, instance);
		if (windows) {
			if (fn.result !== 'void' && instance.signature.resultOwnership !== 'own') fn.result = carrier(fn.result);
			fn.parameters = fn.parameters.map(([symbol, type], i) => [symbol,
				type && !fn.ownedParameters?.[i] && symbol?.ownership !== 'var' ? carrier(type) : type]);
		}
		return fn;
	});

	function legacyDefinitions() {
		const definitions: Function<Context>[] = [];
		let main: Nodes['main'] | undefined;
		if (entry) return { definitions, main };
		for (const node of root.children) {
			if (node.kind === 'comment') continue;
			if (node.kind === 'main' && !main) {
				main = node;
				continue;
			}
			if (prepared && (node.kind === 'type' || node.kind === 'extend' || node.kind === 'import' ||
				(node.kind === 'def' && (node.value.kind === 'fn' || astDispatchArms<Context>(node.value)))))
				continue;
			if (node.kind !== 'def' || node.value.kind !== 'fn') unsupported(node);
			const fn = checkedFunction<Context>(node.value, `gb.fn.${definitions.length}`);
			definitions.push(fn);
			functions.set(node.symbol, fn);
			functions.set(node.value.symbol, fn);
		}
		if (!main) throw new CompilerError('LLVM target requires a main block', root);
		return { definitions, main };
	}

	type EntryPhase = 'initial' | 'main' | 'library' | 'dispose';

	function emitBody(fn: Function<Context>, phase?: EntryPhase): string {
		const isMain = phase === 'main';
		let locals = new Map<CheckedSymbol, Value>();
		let facts = fn.facts;
		let frame = fn.frame;
		const activeStreams = new Set<Function<Context>>();
		const args = fn.parameters.flatMap(([, type], index) => type ? [`${abiType(type)} %arg${index}`] : []);
		const resultType = fn.result === 'void' ? 'void' : abiType(fn.result);
		const allocations: string[] = [];
		const lines = [`define ${isMain ? '' : 'internal '}${resultType} @${fn.name}(${args.join(', ')}) {`, 'entry:'];
		let block = 'entry';
		let nextBlock = 0;
		let nextValue = 0;
		let dollar: Value | undefined;
		type Scope = { parent?: Scope; slots?: string[]; bindings?: Map<object, string> };
		type Exit = { label: string; scope: Scope };
		let scope: Scope = {};
		let breakLabel: Exit | undefined;
		let completion: { label?: string; scope: Scope } | undefined;
		fn.parameters.forEach(([symbol, type], index) => {
			if (!type) return;
			const argument = unpack(type, `%arg${index}`);
			if (symbol) locals.set(symbol, argument);
			if (fn.ownedParameters?.[index]) track(argument, scope);
			if (fn.input && index === 0) dollar = argument;
		});
		function instruction(text: string) {
			lines.push(`  ${text}`);
		}

		function register(text: string): string {
			const operand = `%v${nextValue++}`;
			instruction(`${operand} = ${text}`);
			return operand;
		}

		function storage(type: string): string {
			const pointer = `%v${nextValue++}`;
			allocations.push(`  ${pointer} = alloca ${type}`);
			return pointer;
		}

		function heapTags(type: Shape, node: Node): number[] {
			return type.variants?.filter(variant => variant.type === 'ptr').map(variant => variantTag(variant, node)) ?? [];
		}

		function heapPointer(input: Value): string | undefined {
			if (input.type === 'ptr') return input.operand;
			const tags = heapTags(input, root);
			if (tags.length) {
				const pointer = register(`inttoptr ${irType(input.type)} ${input.operand} to ptr`);
				const test = tags.map(tag => register(`icmp eq i8 ${input.tag}, ${tag}`))
					.reduce((left, right) => register(`or i1 ${left}, ${right}`), 'false');
				return register(`select i1 ${test}, ptr ${pointer}, ptr null`);
			}
		}

		function retain(input: Value): void {
			const pointer = heapPointer(input);
			if (pointer !== undefined) {
				runtime.add(referenceRuntime);
				instruction(`call void @gb.retain(ptr ${pointer})`);
			}
		}

		function referenceSlot(owner = scope): string {
			runtime.add(referenceRuntime);
			const slot = storage('ptr');
			allocations.push(`  store ptr null, ptr ${slot}`);
			(owner.slots ??= []).push(slot);
			return slot;
		}

		function replaceReference(slot: string, input: Value): void {
			const pointer = heapPointer(input) ?? 'null';
			instruction(`call void @gb.retain(ptr ${pointer})`);
			release(slot);
			instruction(`store ptr ${pointer}, ptr ${slot}`);
		}

		function track<T extends Value>(input: T, owner = scope, binding?: object): T {
			const pointer = heapPointer(input);
			if (pointer === undefined) return input;
			const slot = referenceSlot(owner);
			instruction(`store ptr ${pointer}, ptr ${slot}`);
			input.slots = [slot];
			if (binding) (owner.bindings ??= new Map<object, string>()).set(binding, slot);
			return input;
		}

		function release(slot: string): void {
			instruction(`call void @gb.release(ptr ${register(`load ptr, ptr ${slot}`)})`);
			instruction(`store ptr null, ptr ${slot}`);
		}

		function cleanup(stop?: Scope): void {
			for (let owner: Scope | undefined = scope; owner && owner !== stop; owner = owner.parent)
				if (owner.slots) for (const slot of owner.slots) release(slot);
		}

		function scoped<T>(run: () => T): T {
			const outer = scope;
			scope = { parent: outer };
			try {
				const result = run();
				cleanup(outer);
				return result;
			} finally {
				scope = outer;
			}
		}

		function statementScope(statement: Node, run: () => void): void {
			scoped(run);
			for (const binding of facts?.lastUses?.get(statement) ?? []) {
				const slot = scope.bindings?.get(binding);
				if (slot) release(slot);
			}
		}

		function value(type: Representation, text: string): Value {
			return { type, operand: register(text) };
		}

		function operand(input: Value, type: Representation, node: Node): string {
			if (input.type !== type || input.tag !== undefined) return unsupported(node);
			return input.operand;
		}

		function cast(input: Value, type: Representation, opcode: string): string {
			return register(`${opcode} ${irType(input.type)} ${input.operand} to ${irType(type)}`);
		}

		function coerce(input: Value, type: Representation, node: Node, explicit = false): string {
			const from = irType(input.type);
			const to = irType(type);
			if (from === to) return input.operand;
			if (from === 'ptr' || to === 'ptr' || isVector(from) || isVector(to) ||
			from === 'i128' || to === 'i128') return unsupported(node);
			if (from === 'i32' && to === 'i64')
				return cast(input, type, (isUnsigned(input.type) || (explicit && isUnsigned(type))) ? 'zext' : 'sext');
			if (isFloat(type)) {
				if (isFloat(input.type)) return cast(input, type, to === 'double' ? 'fpext' : 'fptrunc');
				if (from !== 'i1') return cast(input, type, isUnsigned(input.type) ? 'uitofp' : 'sitofp');
			}
			if (explicit && to === 'i32' && from === 'i64') return cast(input, type, 'trunc');
			throw new CompilerError('LLVM target does not support this scalar conversion', node);
		}

		function encodeVariant(input: Value, width: 'i64' | 'i128'): string {
			const ir = irType(input.type);
			if (ir === 'ptr') return register(`ptrtoint ptr ${input.operand} to ${width}`);
			const bits = variantBits(ir);
			const encoded = bits === ir ? input.operand : register(`bitcast ${ir} ${input.operand} to ${bits}`);
			return resizePayload(encoded, bits, width);
		}

		function resizePayload(input: string, from: string, to: string): string {
			if (from === to) return input;
			const op = from === 'i128' || (from === 'i64' && to !== 'i128') ? 'trunc' : 'zext';
			return register(`${op} ${from} ${input} to ${to}`);
		}

		function decodeVariant(input: Value, variant: Variant): Value {
			const ir = irType(variant.type);
			const from = irType(input.type);
			if (ir === 'ptr') {
				const operand = register(`inttoptr ${from} ${input.operand} to ptr`);
				const decoded = { ...variant, slots: input.slots, operand };
				return input.view && variant.heap?.family === 'buffer'
					? { ...decoded, view: true, data: input.data, extent: input.extent } : decoded;
			}
			const width = variantBits(ir);
			const bits = resizePayload(input.operand, from, width);
			return { ...variant, operand: width === ir ? bits : register(`bitcast ${width} ${bits} to ${ir}`) };
		}

		function normalizeShape(input: Value, target: Shape, node: Node): Value {
			if (input.variants && target.variants) {
				const source = input.variants.find(v => v.heap?.name === '__data');
				if (source && !target.variants.some(v => v.heap?.name === '__data')) {
					const test = register(`icmp eq i8 ${input.tag}, ${variantTag(source, node)}`);
					return branch(test, () => decodeVariant(input, source), () => ({ ...input, variants: target.variants }), node, target);
				}
			}
			if (input.heap?.family !== 'data') return input;
			if (target.heap?.family === 'data') return normalizeRecord(input, target.heap, node);
			if (!target.variants || target.variants.some(variant => variantKey(variant) === variantKey(input))) return input;
			const records = target.variants.filter(variant => variant.heap?.family === 'data');
			const source = input.heap;
			const candidate = records.length === 1 ? records[0]?.heap :
				records.find(v => v.heap && root.checked?.canAssign?.(v.heap, source))?.heap;
			return candidate ? normalizeRecord(input, candidate, node) : input;
		}

		function pack(input: Value, target: Shape, node: Node, ownership?: 'retain' | 'move'): string {
			input = normalizeShape(input, target, node);
			if (ownership && hasHeap(target)) {
				const slots = ownership === 'move' && hasResource(input) ? input.slots : undefined;
				if (slots?.[0]) {
					instruction(`store ptr null, ptr ${slots[0]}`);
					for (const prior of slots.slice(1)) release(prior);
				} else retain(input);
			}
			return packNormalized(input, target, node);
		}

		function packNormalized(input: Value, target: Shape, node: Node): string {
			if (input.variants && !target.variants) return unsupported(node);
			if (!target.variants && input.tag !== undefined) return unsupported(node);
			let payload = input.operand;
			let tag = input.tag ?? '0';
			if (!target.variants) payload = coerce(input, target.type, node);
			else if (!input.variants) {
				const chosen = target.variants.find(variant => variantKey(variant) === variantKey(input));
				if (!chosen) return unsupported(node);
				payload = encodeVariant(input, target.type === 'i128' ? 'i128' : 'i64');
				const scalarTag = variantTag(chosen, node);
				tag = String(scalarTag);
			} else payload = resizePayload(payload, irType(input.type), irType(target.type));
			if (!target.view && !target.variants) return payload;
			const type = abiType(target);
			let packed = register(`insertvalue ${type} poison, ${irType(target.type)} ${payload}, 0`);
			if (target.variants) packed = register(`insertvalue ${type} ${packed}, i8 ${tag}, 1`);
			if (!target.view) return packed;
			const field = target.variants ? 2 : 1;
			const data = register(`insertvalue ${type} ${packed}, ptr ${input.data ?? 'null'}, ${field}`);
			return register(`insertvalue ${type} ${data}, i32 ${input.extent ?? 0}, ${field + 1}`);
		}

		function movedValue(input: Value, target: Shape, node: Node): Value {
			return track(unpack(target, pack(input, target, node, 'move')));
		}

		function unpack(target: Shape, input: string, owner?: string): Value {
			const slots = owner ? [owner] : undefined;
			if (!target.view && !target.variants) return { ...target, slots, operand: input };
			const abi = abiType(target);
			const field = (i: number) => register(`extractvalue ${abi} ${input}, ${i}`);
			const result = { ...target, slots, operand: field(0), tag: target.variants ? field(1) : undefined };
			if (!target.view) return result;
			const offset = target.variants ? 2 : 1;
			return { ...result, data: field(offset), extent: field(offset + 1) };
		}

		function integer(input: Value, node: Node): Integer {
			if (input.type === 'i1' || input.type === 'ptr' || isVector(input.type) || input.type === 'i128' ||
				isFloat(input.type) || input.tag !== undefined) return unsupported(node);
			return input.type;
		}

		function integerType(lhs: Value, rhs: Value, node: Node): 'i32' | 'i64' {
			const left = irType(integer(lhs, node));
			const right = irType(integer(rhs, node));
			return left === 'i64' || right === 'i64' ? 'i64' : 'i32';
		}

		function arithmeticValue(node: Nodes[keyof typeof arithmetic]): Value {
			const [left, right] = node.children;
			const lhs = expr(left), rhs = expr(right);
			if (lhs.tag !== undefined || rhs.tag !== undefined) return unsupported(node);
			const opcode = arithmetic[node.kind];
			if (lhs.type === float32x4 && rhs.type === float32x4) {
				const vectorOpcode = node.kind === '%' ? 'div' : opcode;
				return value(float32x4, `f${vectorOpcode} ${float32x4} ${lhs.operand}, ${rhs.operand}`);
			}
			const division = node.kind === '/' || node.kind === '%';
			const numeric = facts?.numeric.get(node) ?? node.numeric;
			const type = scalar(numeric?.valueType) ?? integerType(lhs, rhs, node);
			const ir = irType(type);
			const first = coerce(lhs, type, left), second = coerce(rhs, type, right);
			if (isFloat(type)) return value(type, `f${opcode} ${ir} ${first}, ${second}`);
			if (!division)
				return value(type, `${opcode} ${ir} ${first}, ${second}`);
			if (!numeric || type === 'i1' || type === 'ptr') return unsupported(node);
			return divide(node, type, first, second, numeric);
		}

		function divide(
			node: Nodes['/' | '%'], type: Integer, first: string, second: string,
			numeric: NumericOperationFacts<CheckedAstType>,
		): Value {
			const ir = irType(type);
			const zero = register(`icmp eq ${ir} ${second}, 0`);
			const { zeroError, overflowError } = numeric;
			if (!zeroError) trapIf(zero);
			const signed = !numeric.unsigned;
			const operation = node.kind;
			const success = () => {
				let divisor = second;
				if (signed && operation === '%') {
					const negativeOne = register(`icmp eq ${ir} ${second}, -1`);
					divisor = register(`select i1 ${negativeOne}, ${ir} 1, ${ir} ${second}`);
				}
				return value(type, `${signed ? 's' : 'u'}${arithmetic[operation]} ${ir} ${first}, ${divisor}`);
			};
			const checked = shape(numeric.resultType, node);
			const nonzero = () => {
				if (!signed || operation !== '/') return success();
				const minimum = register(`icmp eq ${ir} ${first}, ${numeric.signedMinimum}`);
				const negativeOne = register(`icmp eq ${ir} ${second}, -1`);
				const overflow = register(`and i1 ${minimum}, ${negativeOne}`);
				if (overflowError) return branch(overflow, () => errorRecord(overflowError, node,
					logicalOrigin(node), `${numeric.valueType.name} division`), success, node, checked);
				trapIf(overflow);
				return success();
			};
			return zeroError
				? branch(zero, () => errorRecord(zeroError, node), nonzero, node, checked)
				: nonzero();
		}

		function complement(node: Nodes['~']): Value {
			const [child] = node.children;
			const input = expr(child);
			const type = integer(input, child);
			const result = value(type, `xor ${irType(type)} ${input.operand}, -1`);
			const target = facts?.types.get(node);
			return target ? narrow(result, type, target) : result;
		}

		function bitwiseValue(node: Nodes[keyof typeof bitwise]): Value {
			const [left, right] = node.children;
			const lhs = expr(left), rhs = expr(right);
			const type = integerType(lhs, rhs, node);
			const first = coerce(lhs, type, left);
			let second = coerce(rhs, type, right);
			const inferred = scalar(facts?.types.get(node));
			const result = inferred === (type === 'i32' ? 'u32' : 'u64') ? inferred : type;
			const opcode = node.kind === ':>' && isUnsigned(result) ? 'lshr' : bitwise[node.kind];
			if (node.kind === '<:' || node.kind === ':>')
				second = register(`and ${type} ${second}, ${type === 'i32' ? 31 : 63}`);
			return value(result, `${opcode} ${type} ${first}, ${second}`);
		}

		function payload(pointer: string): string {
			return register(`getelementptr %gb.heap, ptr ${pointer}, i32 1`);
		}

		function header(pointer: string, capacity = false): string {
			return register(`getelementptr %gb.heap, ptr ${pointer}, i32 0, i32 ${capacity ? 3 : 2}`);
		}

		function bufferData(input: Value) {
			const base = payload(input.operand);
			return input.data ? register(`select i1 ${register(`icmp ne ptr ${input.data}, null`)}, ptr ${input.data}, ptr ${base}`) : base;
		}

		function bufferHeader(input: Value) {
			if (!input.view) return header(input.operand);
			const slot = storage('[2 x i32]');
			instruction(`store i32 ${length(input)}, ptr ${slot}`);
			instruction(`store i32 ${length(input, true)}, ptr ${register(`getelementptr i32, ptr ${slot}, i32 1`)}`);
			return slot;
		}

		function length(input: Value, capacity = false): string {
			const pointer = input.operand;
			const [read, nonnull, , empty] = branches<string | void>(register(`icmp ne ptr ${pointer}, null`),
				() => register(`load i32, ptr ${header(pointer, capacity)}`), () => {});
			const size = register(`phi i32 [ ${read}, %${nonnull} ], [ 0, %${empty} ]`);
			return input.data ? register(`select i1 ${register(`icmp ne ptr ${input.data}, null`)}, i32 ${input.extent}, i32 ${size}`) : size;
		}

		function allocate(type: CheckedAstType | undefined, bytes: string | number, len: string | number, cap: string | number, drop = 'null', fallible = false): Value {
			runtime.add(referenceRuntime);
			runtime.add(allocator);
			runtime.add('declare void @llvm.trap()');
			runtime.add('declare i32 @fflush(ptr)');
			const name = fallible ? '@gb.try.allocate' : '@gb.allocate';
			const result: Value = { heap: type, type: 'ptr', operand: register(
				`call ptr ${name}(i64 ${bytes}, i32 ${len}, i32 ${cap}, ptr ${drop})`,
			) };
			return fallible ? result : track(result);
		}

		function constantString(text: string): Value {
			const literals = strings ??= new Map<string, string>();
			let name = literals.get(text);
			if (!name) {
				name = `@.string.${literals.size}`;
				literals.set(text, name);
				const bytes = (encoder ??= new TextEncoder()).encode(text);
				const data = Array.from(bytes, byte => `\\${byte.toString(16).padStart(2, '0')}`).join('');
				runtime.add(`${name} = private unnamed_addr constant { %gb.heap, [${bytes.length} x i8] } { ${staticHeap(bytes.length)}, [${bytes.length} x i8] c"${data}" }`);
				runtime.add(referenceRuntime);
			}
			return { type: 'ptr', operand: name };
		}

		function copyBytes(target: string, source: string, count: string): void {
			runtime.add('declare void @llvm.memcpy.p0.p0.i64(ptr, ptr, i64, i1)');
			instruction(`call void @llvm.memcpy.p0.p0.i64(ptr ${target}, ptr ${source}, i64 ${count}, i1 false)`);
		}

		function formatFloat(input: Value, output: string, node: Node): string {
			if (target === 'wasm32') {
				runtime.add('declare i32 @ftoa(double, ptr, i32) "wasm-import-module"="env" "wasm-import-name"="ftoa"');
				return register(`call i32 @ftoa(double ${coerce(input, 'double', node)}, ptr ${output}, i32 32)`);
			}
			runtime.add('declare i32 @snprintf(ptr, i64, ptr, ...)');
			runtime.add(floatOutput);
			return register(`call i32 @gb.format.float(double ${coerce(input, 'double', node)}, ptr ${output})`);
		}

		function asString(input: Value, node: Node, type?: CheckedAstType): Value {
			if (input.tag !== undefined) return unsupported(node);
			if (input.type === 'ptr') {
				if (input.heap?.family === 'buffer' || input.heap?.family === 'data') return unsupported(node);
				return input;
			}
			if (input.type === 'i1') {
				const yes = constantString('true');
				const no = constantString('false');
				return value('ptr', `select i1 ${input.operand}, ptr ${yes.operand}, ptr ${no.operand}`);
			}
			if (type?.family === 'char' || input.character) return characterString(input);
			if (isVector(input.type) || input.type === 'i128') return unsupported(node);
			const result = allocate(undefined, 32, 0, 1);
			const data = payload(result.operand);
			let count: string;
			if (isFloat(input.type)) count = formatFloat(input, data, node);
			else {
				const ir = irType(input.type);
				const format = integerFormat(input.type);
				runtime.add('declare i32 @snprintf(ptr, i64, ptr, ...)');
				count = register(`call i32 (ptr, i64, ptr, ...) @snprintf(ptr ${data}, i64 32, ptr ${format}, ${ir} ${input.operand})`);
			}
			instruction(`store i32 ${count}, ptr ${header(result.operand)}`);
			return result;
		}

		function characterString(input: Value): Value {
			const result = allocate(undefined, 4, 0, 1);
			encodeCharacter(input.operand, payload(result.operand),
				bytes => instruction(`store i32 ${bytes}, ptr ${header(result.operand)}`));
			return result;
		}

		function encodeCharacter(bits: string, data: string, finish: (bytes: number) => void): void {
			const bound = [0, 0x80, 0x800, 0x10000];
			function write(index: number, shift: number, prefix: number): void {
				const shifted = shift ? register(`lshr i32 ${bits}, ${shift}`) : bits;
				const chunk = index ? register(`and i32 ${shifted}, 63`) : shifted;
				const extended = prefix ? register(`or i32 ${chunk}, ${prefix}`) : chunk;
				const byte = register(`trunc i32 ${extended} to i8`);
				instruction(`store i8 ${byte}, ptr ${register(`getelementptr i8, ptr ${data}, i32 ${index}`)}`);
			}
			function encode(bytes: number): void {
				const prefix = [0, 0, 0xc0, 0xe0, 0xf0][bytes] ?? 0;
				for (let index = 0; index < bytes; index++)
					write(index, (bytes - index - 1) * 6, index ? 0x80 : prefix);
				finish(bytes);
			}
			function width(bytes: number): void {
				if (bytes === 4) encode(bytes);
				else branches(register(`icmp ult i32 ${bits}, ${bound[bytes]}`),
					() => encode(bytes), () => width(bytes + 1));
			}
			width(1);
		}

		function stringLiteral(node: Nodes['string'] | Nodes['interp']): Value {
			const chunks = facts?.literals?.get(node);
			if (!chunks) return unsupported(node);
			if (node.kind === 'string') return constantString(chunks[0] ?? '');
			const parts: Value[] = [];
			chunks.forEach((chunk, index) => {
				if (chunk) parts.push(constantString(chunk));
				const child = node.children[index];
				if (child) {
					const conversion = facts?.interpolation?.get(child);
					parts.push(conversion ? emitBound(conversion, child) ?? unsupported(child)
						: asString(expr(child), child, facts?.types.get(child)));
				}
			});
			const sizes = parts.map(part => register(`zext i32 ${length(part)} to i64`));
			const bytes = sizes.reduce((sum, size) => register(`add i64 ${sum}, ${size}`), '0');
			trapIf(register(`icmp ugt i64 ${bytes}, 2147483647`));
			const result = allocate(facts?.types.get(node), bytes, register(`trunc i64 ${bytes} to i32`), 1);
			let destination = payload(result.operand);
			parts.forEach((part, index) => {
				const size = sizes[index];
				if (size === undefined) return;
				branches(register(`icmp ne i64 ${size}, 0`), () => {
					copyBytes(destination, payload(part.operand), size);
				}, () => {});
				destination = register(`getelementptr i8, ptr ${destination}, i64 ${size}`);
			});
			return result;
		}

		function loadMember(type: Shape, address: string): Value {
			const ir = memoryType(type);
			const loaded = register(`load ${ir}, ptr ${address}${memberAlignment(type)}`);
			if (ir === 'i8' || ir === 'i16')
				return { ...type, operand: register(`${isUnsigned(type.type) ? 'zext' : 'sext'} ${ir} ${loaded} to i32`) };
			return unpack(type, loaded);
		}

		function storeMember(input: Value, type: Shape, address: string, node: Node): void {
			const ir = memoryType(type);
			const packed = pack(input, type, node, 'move');
			const stored = ir === 'i8' || ir === 'i16' ? register(`trunc i32 ${packed} to ${ir}`) : packed;
			instruction(`store ${ir} ${stored}, ptr ${address}${memberAlignment(type)}`);
		}

		function storageKey(type: Shape, node: Node): string {
			const ir = memoryType(type);
			const refs = heapTags(type, node);
			return refs.length ? `${ir}:${refs.join(',')}` : ir;
		}

		function dropMember(type: Shape, slot: string, node: Node, address: string): string {
			const ir = memoryType(type);
			const load = `  ${slot}.value = load ${ir}, ptr ${slot}${memberAlignment(type)}`;
			if (!type.variants)
				return `${address}\n${load}\n  call void @gb.release(ptr ${slot}.value)`;
			const lines = [
				address, load,
				`  ${slot}.payload = extractvalue ${ir} ${slot}.value, 0`,
				`  ${slot}.tag = extractvalue ${ir} ${slot}.value, 1`,
			];
			const tags = heapTags(type, node);
			const tests = tags.map(tag => {
				const test = `${slot}.test${tag}`;
				lines.push(`  ${test} = icmp eq i8 ${slot}.tag, ${tag}`);
				return test;
			});
			const test = tests.reduce((left, right, index) => {
				const combined = `${slot}.or${index}`;
				lines.push(`  ${combined} = or i1 ${left}, ${right}`);
				return combined;
			}, 'false');
			const pointer = `${slot}.pointer`;
			lines.push(`  ${pointer} = inttoptr ${irType(type.type)} ${slot}.payload to ptr`);
			lines.push(`  ${slot}.owned = select i1 ${test}, ptr ${pointer}, ptr null`, `  call void @gb.release(ptr ${slot}.owned)`);
			return lines.join('\n');
		}

		function recordLayout(type: CheckedAstType | undefined, node: Node) {
			const members = recordFields(type);
			let nextLabel = 0;
			const fields = Object.entries(members).flatMap(([key, member]) => {
				let position = Number(key);
				if (!Number.isInteger(position) || position < 0 || String(position) !== key) {
					while (Object.hasOwn(members, nextLabel)) nextLabel++;
					position = nextLabel++;
				}
				return member.type?.family === 'void' ? [] :
					[[key, shape(key === '__trace' ? entry?.traceType : member.type, node), position] as const];
			});
			const layout = `{ ${fields.map(([, type]) => memoryType(type)).join(', ')} }`;
			return { fields, layout };
		}

		function allocateRecord(type: CheckedAstType | undefined, node: Node, fallible = false) {
			const { fields, layout } = recordLayout(type, node);
			const key = `record:${fields.map(([, item]) => storageKey(item, node)).join(';')}`;
			const destructors = drops ??= new Map<string, string>();
			let drop = destructors.get(key);
			if (drop === undefined) {
				const heapFields = fields.flatMap(([, item], index) => hasHeap(item) ? [index] : []);
				drop = heapFields.length ? `@gb.drop.record.${destructors.size}` : 'null';
				destructors.set(key, drop);
				if (heapFields.length) {
					const members = heapFields.map(index => {
						const field = fields[index]?.[1];
						if (!field) return unsupported(node);
						const slot = `%slot${index}`;
						return dropMember(field, slot, node, `  ${slot} = getelementptr ${layout}, ptr %data, i32 0, i32 ${index}`);
					});
					runtime.add(`define internal void ${drop}(ptr %object) {
entry:
  %data = getelementptr %gb.heap, ptr %object, i32 1
${members.join('\n')}
  ret void
}`);
				}
			}
			const result = allocate(type, sizeOf(layout), 0, 0, drop, fallible);
			return { result, data: payload(result.operand), fields, layout };
		}

		function fieldAddress(layout: string, data: string, index: number): string {
			return register(`getelementptr ${layout}, ptr ${data}, i32 0, i32 ${index}`);
		}

		function widerLiteral(node: Nodes['data'], target: CheckedAstType) {
			const source = facts?.types.get(node);
			return hasHandle(target) && Object.keys(recordFields(source)).some(key => !Object.hasOwn(recordFields(target), key));
		}

		function record(node: Nodes['data'], type = facts?.types.get(node)): Value {
			const items = node.children[0]?.kind === ',' ? node.children[0].children : node.children;
			const first = items[0];
			if (items.length === 1 && first && first.kind !== 'propdef') return expr(first);
			const record = allocateRecord(type, node);
			const { result, data, fields, layout } = record;
			storeTrace(record, type, node);
			for (const [position, item] of items.entries()) {
				const key = item.kind === 'propdef' && item.label ? item.symbol.name : String(position);
				if (key === undefined) return unsupported(item);
				const index = fields.findIndex(field => field[0] === key);
				const target = fields[index]?.[1];
				const child = item.kind === 'propdef' ? item.value : item;
				if (!child) return unsupported(item);
				if (recordFields(type)[key]?.type?.family === 'void') {
					evaluate(child);
					continue;
				}
				if (!target) return unsupported(item);
				const input = expr(child);
				storeMember(input, target, fieldAddress(layout, data, index), item);
			}
			return result;
		}

		function staticFrame(name: string, owner: string, line: number, file = ''): string {
			const key = JSON.stringify([name, owner, line, file]);
			const frames = traceFrames ??= new Map<string, string>();
			const existing = frames.get(key);
			if (existing) return existing;
			const symbol = `@gb.frame.${frames.size}`;
			frames.set(key, symbol);
			const header = staticHeap(4);
			const layout = '{ ptr, ptr, ptr, i32 }';
			const fields = [name, owner, file].map(text => `ptr ${constantString(text).operand}`);
			runtime.add(`${symbol} = private constant { %gb.heap, ${layout} } { ${header}, ${layout} { ${fields.join(', ')}, i32 ${line} } }`);
			return symbol;
		}

		function logicalOrigin(node: Node): string {
			return (node.kind === 'data' || node.kind === 'call' ? node.originFn : undefined) ?? frame?.name ?? 'main';
		}

		function staticTrace(origin: string): string {
			const handle = `${origin}.trace`;
			runtime.add(`${handle} = private constant { %gb.heap, ptr } { ${staticHeap(1)}, ptr ${origin} }`);
			return handle;
		}

		function captureTrace(type: CheckedAstType | undefined, node: Node, owner: string, fallible = false): string {
			const origin = staticFrame(type?.name ?? '', owner, node.line + 1, entry?.sourcePaths?.get(node.source));
			if (!entry?.debug || type?.name === 'OutOfMemory') return staticTrace(origin);
			enableDebugTrace();
			return register(`call ptr ${fallible ? '@gb.try.capture' : '@gb.trace.capture'}(ptr ${origin})`);
		}

		function storeTrace(
			{ fields, data, layout }: ReturnType<typeof allocateRecord>,
			type: CheckedAstType | undefined,
			node: Node,
			owner = logicalOrigin(node),
			captured?: string,
		): void {
			const index = fields.findIndex(([name]) => name === '__trace');
			if (index < 0) return;
			const trace = captured ?? captureTrace(type, node, owner);
			instruction(`store ptr ${trace}, ptr ${fieldAddress(layout, data, index)}`);
		}

		function errorRecord(type: CheckedAstType, node: Node, owner = logicalOrigin(node), operation?: string): Value {
			const record = allocateRecord(type, node);
			storeTrace(record, type, node, owner);
			if (operation !== undefined) storeOperation(record, operation, node);
			return record.result;
		}

		function storeOperation({ fields, layout, data }: ReturnType<typeof allocateRecord>, operation: string, node: Node): void {
			const index = fields.findIndex(([name]) => name === 'operation');
			const field = fields[index]?.[1] ?? unsupported(node);
			storeMember(constantString(operation), field, fieldAddress(layout, data, index), node);
		}

		function staticOom(node: Node, oom: CheckedAstType): Value {
			const owner = logicalOrigin(node);
			const origin = staticFrame('OutOfMemory', owner, node.line + 1, entry?.sourcePaths?.get(node.source));
			const fallback = `${origin}.error`;
			runtime.add(`${fallback} = private constant { %gb.heap, ptr } { ${staticHeap(0)}, ptr ${staticTrace(origin)} }`);
			return { type: 'ptr', heap: oom, operand: fallback };
		}

		function fallibleError(node: Node, type: CheckedAstType, result: Shape, operation?: string): Value {
			const owner = logicalOrigin(node);
			const oom = result.variants?.find(variant => variant.heap?.name === 'OutOfMemory')?.heap;
			if (!oom) return errorRecord(type, node, owner, operation);
			const failed = () => staticOom(node, oom);
			const record = allocateRecord(type, node, true);
			const box = record.result;
			return branch(register(`icmp eq ptr ${box.operand}, null`), failed, () => {
				const trace = captureTrace(type, node, owner, true);
				const finish = () => {
					storeTrace(record, type, node, owner, trace);
					if (operation !== undefined) storeOperation(record, operation, node);
					return track(box);
				};
				if (!entry?.debug) return finish();
				return branch(register(`icmp eq ptr ${trace}, null`), () => {
					instruction(`call void @gb.release(ptr ${box.operand})`);
					return failed();
				}, finish, node, result);
			}, node, result);
		}

		function enableDebugTrace(): void {
			runtime.add(referenceRuntime);
			runtime.add(allocator);
			runtime.add('declare void @llvm.trap()');
			runtime.add('declare i32 @fflush(ptr)');
			runtime.add(debugTrace);
		}

		function updateFrame(target: Function<Context>, operation: 'push' | 'replace'): boolean {
			if (!entry?.debug || !target.frame) return false;
			enableDebugTrace();
			const { name, line } = target.frame;
			instruction(`call void @gb.trace.${operation}(ptr ${staticFrame(name, name, line)})`);
			return true;
		}

		function traceOperation(name: string, args: readonly Value[], node: Node): Value {
			const error = args[0] ?? unsupported(node);
			const trace = recordMember(error, '__trace', node);
			if (name === 'stack') return trace;
			if (name === 'frames') return { type: 'i32', operand: length(trace) };
			const index = args[1] ? scalarArgument(args[1], 'i32', node) : '0';
			if (args[1]) trapIf(register(`icmp uge i32 ${index}, ${length(trace)}`));
			const type = shape(trace.heap?.elem, node);
			return loadMember(type, register(`getelementptr ptr, ptr ${payload(trace.operand)}, i32 ${index}`));
		}

		function sameRecord(left: CheckedAstType | undefined, right: CheckedAstType | undefined, node: Node): boolean {
			if (left === right) return true;
			const a = recordLayout(left, node).fields;
			const b = recordLayout(right, node).fields;
			return a.length === b.length && a.every(([name, first], index) => {
				const other = b[index];
				if (name !== other?.[0]) return false;
				const second = other[1];
				return storageKey(first, node) === storageKey(second, node) &&
					(first.heap?.family !== 'data' || second.heap?.family !== 'data' || sameRecord(first.heap, second.heap, node));
			});
		}

		function normalizeRecord(input: Value, target: CheckedAstType, node: Node): Value {
			const source = input.heap;
			if (sameRecord(source, target, node)) return { ...input, heap: target };
			if (input.tag !== undefined) return unsupported(node);
			const { fields, layout } = recordLayout(source, node);
			const [converted, live, , empty] = branches<Value | undefined>(register(`icmp ne ptr ${input.operand}, null`), () => {
				const data = inline ? undefined : payload(input.operand);
				const destination = allocateRecord(target, node);
				for (const [index, [key, type]] of destination.fields.entries()) {
					const from = fields.findIndex(field => field[0] === key);
					const actual = fields[from]?.[1];
					if (!actual) return unsupported(node);
					const value = data ? loadMember(actual, fieldAddress(layout, data, from)) : recordMember(input, key, node);
					storeMember(value, type, fieldAddress(destination.layout, destination.data, index), node);
				}
				return destination.result;
			}, () => undefined);
			if (!converted) return unsupported(node);
			const operand = register(`phi ptr [ ${converted.operand}, %${live} ], [ null, %${empty} ]`);
			const slots = converted.slots?.concat(input.slots ?? []);
			return { type: 'ptr', heap: target, operand, slots };
		}

		function recordMember(input: Value, field: number | string | undefined, node: Node, fallback?: number): Value {
			const { fields, layout } = recordLayout(input.heap, node);
			const named = typeof field === 'string' ? fields.findIndex(([key]) => key === field) : -1;
			const position = typeof field === 'number' ? field : fallback;
			const index = named >= 0 ? named : fields.findIndex(([, , slot]) => slot === position);
			const target = fields[index]?.[1];
			if (!target) return unsupported(node);
			const pointer = operand(input, 'ptr', node);
			const abi = abiType(target);
			const [loaded, from, , zero] = branches<string | void>(register(`icmp ne ptr ${pointer}, null`), () => {
				const read = () => pack(loadMember(target, fieldAddress(layout, payload(pointer), index)), target, node);
				if (!inline || !inlineFields(input, node)) return read();
				const [borrow, live, owned, normal] = branches(register(`ptrtoint ptr ${pointer} to i1`), () => {
					const data = register(`getelementptr i8, ptr ${pointer}, i32 -1`);
					const address = fieldAddress(slotType(input, node), data, index);
					return pack(slotValue(target, address, node, false), target, node);
				}, read);
				return register(`phi ${abi} [ ${borrow}, %${live} ], [ ${owned}, %${normal} ]`);
			}, () => {});
			return unpack(target, register(`phi ${abi} [ ${loaded}, %${from} ], [ zeroinitializer, %${zero} ]`));
		}

		function member(node: Nodes['.']): Value {
			const projected = facts?.projections?.get(node);
			if (projected) {
				const { selected, initializers } = projected;
				if (!initializers) return expr(selected);
				let result: Value | undefined;
				for (const value of initializers) {
					if (value === selected) result = expr(value);
					else discardInitializer(value);
				}
				return result ?? unsupported(node);
			}
			const [receiver, field] = node.children;
			const input = expr(receiver);
			const target = field.kind === 'number' ? Number(field.value) : field.kind === 'ident' ? field.symbol.name : undefined;
			return recordMember(input, target, field);
		}

		function bufferBytes(type: string, count: string): string {
			return register(`mul i64 ${register(`zext i32 ${count} to i64`)}, ${sizeOf(type)}`);
		}

		function inlineFields(elem: Shape, node: Node) {
			if (elem.heap?.family === 'data' && !isNativeHandle(elem.heap))
				return recordLayout(elem.heap, node).fields;
		}

		function slotType(elem: Shape, node: Node): string {
			const fields = inlineFields(elem, node);
			if (!fields) return memoryType(elem);
			const members = fields.map(([, type]) => slotType(type, node));
			members.push('[0 x i16]');
			return `{ ${members.join(', ')} }`;
		}

		function slotValue(elem: Shape, slot: string, node: Node, move: boolean): Value {
			const fields = inlineFields(elem, node);
			if (!fields) return loadMember(elem, slot);
			if (!move) return { ...elem, operand: register(`getelementptr i8, ptr ${slot}, i32 1`) };
			const record = allocateRecord(elem.heap, node);
			const ir = slotType(elem, node);
			fields.forEach(([, type], index) => {
				const input = slotValue(type, fieldAddress(ir, slot, index), node, true);
				const address = fieldAddress(record.layout, record.data, index);
				if (input.slots?.[0]) instruction(`store ptr null, ptr ${input.slots[0]}`);
				if (hasHeap(type)) instruction(`store ${memoryType(type)} ${packNormalized(input, type, node)}, ptr ${address}${memberAlignment(type)}`);
				else storeMember(input, type, address, node);
			});
			return record.result;
		}

		function storeSlot(input: Value, elem: Shape, slot: string, node: Node) {
			const fields = inlineFields(elem, node);
			if (!fields) return storeMember(input, elem, slot, node);
			const ir = slotType(elem, node);
			fields.forEach(([key, type], index) =>
				storeSlot(recordMember(input, key, node), type, fieldAddress(ir, slot, index), node));
		}

		function slotDrop(elem: Shape, node: Node): string {
			const ir = slotType(elem, node);
			function drop(type: Shape, address: string, path: string): string {
				if (!hasHeap(type)) return '';
				const fields = inlineFields(type, node);
				if (!fields) return dropMember(type, address, node,
					`  ${address} = getelementptr ${ir}, ptr %slot, i32 0${path}`);
				return fields.map(([, member], i) => drop(member, `${address}.${i}`, `${path}, i32 ${i}`)).join('\n');
			}
			const body = drop(elem, '%field', '');
			if (!body.trim()) return 'null';
			const destructors = drops ??= new Map<string, string>();
			let name = destructors.get(body);
			if (!name) {
				name = `@gb.drop.slot.${destructors.size}`;
				destructors.set(body, name);
				runtime.add(`define internal void ${name}(ptr %slot) {
entry:
${body}
  ret void
}`);
			}
			return name;
		}

		function buffer(type: CheckedAstType, capacity: Value, node: Node): Value {
			const cap = scalarArgument(capacity, 'i32', node);
			const element = shape(type.elem, node);
			const sparse = type.storage === 'sparse';
			const ir = sparse ? slotType(element, node) : memoryType(element);
			let bytes = bufferBytes(ir, cap);
			if (sparse && type.elem) {
				trapIf(register(`icmp ugt i32 ${cap}, ${slotCapacityLimit(type.elem)}`));
				const map = register(`lshr i32 ${register(`add i32 ${cap}, 7`)}, 3`);
				bytes = register(`add i64 ${bytes}, ${register(`zext i32 ${map} to i64`)}`);
			}
			trapIf(register(`icmp ugt i64 ${bytes}, 2147483639`));
			let drop = 'null';
			const release = sparse ? slotDrop(element, node) : undefined;
			if (hasHeap(element) && release !== 'null') {
				const key = release ?? `buffer:${storageKey(element, node)}`;
				const destructors = drops ??= new Map<string, string>();
				drop = destructors.get(key) ?? `@gb.drop.buffer.${destructors.size}`;
				if (!destructors.has(key)) {
					destructors.set(key, drop);
					const address = `  %slot = getelementptr ${ir}, ptr %data, i32 %index`;
					const body = release ? `${address}
  call void ${release}(ptr %slot)` : dropMember(element, '%slot', node, address);
					runtime.add(dropBuffer(drop, body, sparse ? ir : undefined));
				}
			}
			return allocate(type, bytes, !sparse && type.components?.length ? 0 : cap, cap, drop);
		}

		function vectorLayout(elem: CheckedAstType | undefined, node: Node): { type: Vector; lane: string; lanes: number; align: number } {
			const type = vectorType(elem) ?? unsupported(node);
			return type === uint8x16 ? { type, lane: 'i8', lanes: 16, align: 1 } : { type, lane: 'float', lanes: 4, align: 4 };
		}

		function vectorAddress(buffer: Value, offset: Value, node: Node) {
			const layout = vectorLayout(buffer.heap?.elem, node);
			const pointer = bufferData(buffer);
			const index = scalarArgument(offset, 'i32', node);
			const len = length(buffer);
			const past = register(`icmp ugt i32 ${index}, ${len}`);
			const remaining = register(`sub i32 ${len}, ${index}`);
			const short = register(`icmp ult i32 ${remaining}, ${layout.lanes}`);
			trapIf(register(`or i1 ${past}, ${short}`));
			const address = register(`getelementptr ${layout.lane}, ptr ${pointer}, i32 ${index}`);
			return { ...layout, address };
		}

		function vectorConstructor(arg: Node, node: Node, target: CheckedAstType): Value {
			if (arg.kind === ',') {
				const [buffer, index] = arg.children;
				if (!buffer || !index || arg.children.length !== 2) return unsupported(node);
				const { address, type, align } = vectorAddress(expr(buffer), expr(index), node);
				return value(type, `load ${type}, ptr ${address}, align ${align}`);
			}
			const { type, lane, lanes } = vectorLayout(target.elem, node);
			const input = expr(arg);
			const scalar = type === uint8x16 ? register(`trunc i32 ${scalarArgument(input, 'u8', arg)} to i8`)
				: scalarArgument(input, 'float', arg);
			const first = register(`insertelement ${type} poison, ${lane} ${scalar}, i32 0`);
			return value(type, `shufflevector ${type} ${first}, ${type} poison, <${lanes} x i32> zeroinitializer`);
		}

		function vectorStore(args: readonly Value[], node: Node, assigned?: Node): undefined {
			const [buffer, index, vector] = args;
			if (!buffer || !index) return unsupported(node);
			const { address, type, align } = vectorAddress(buffer, index, node);
			const input = assigned ? expr(assigned) : vector;
			if (!input) return unsupported(node);
			instruction(`store ${type} ${operand(input, type, node)}, ptr ${address}, align ${align}`);
		}

		function equalMask(args: readonly Value[], node: Node) {
			const [left, right] = args;
			if (!left || !right) return unsupported(node);
			const equal = register(`icmp eq ${uint8x16} ${operand(left, uint8x16, node)}, ${operand(right, uint8x16, node)}`);
			const bits = register(`bitcast <16 x i1> ${equal} to i16`);
			return value('u32', `zext i16 ${bits} to i32`);
		}

		function vectorSum(input: Value, node: Node): Value {
			const vector = operand(input, float32x4, node);
			const lane = (index: number) => register(`extractelement ${float32x4} ${vector}, i32 ${index}`);
			const left = register(`fadd float ${lane(0)}, ${lane(1)}`);
			const right = register(`fadd float ${lane(2)}, ${lane(3)}`);
			return value('float', `fadd float ${left}, ${right}`);
		}

		function checkedElement(elem: Shape, slot: string): Value {
			const input = loadMember(elem, slot);
			if (hasResource(elem)) trapIf(register(input.tag === undefined
				? `icmp eq ptr ${input.operand}, null` : `icmp eq i8 ${input.tag}, 0`));
			return input;
		}

		function checkLiveRange(extent: string, check: (index: string) => void) {
			const id = nextBlock++;
			const test = `slots.test${id}`, read = `slots.read${id}`, done = `slots.done${id}`, step = `slots.step${id}`;
			const entry = block;
			instruction(`br label %${test}`);
			label(test);
			const index = register(`phi i32 [ 0, %${entry} ], [ %next${id}, %${step} ]`);
			instruction(`br i1 ${register(`icmp eq i32 ${index}, ${extent}`)}, label %${done}, label %${read}`);
			label(read);
			check(index);
			instruction(`br label %${step}`);
			label(step);
			instruction(`%next${id} = add i32 ${index}, 1`);
			instruction(`br label %${test}`);
			label(done);
		}

		function readElement(elem: Shape, slot: string, node: Node): Value {
			let input: Value;
			if (windows && inline && inlineFields(elem, node)) {
				const [address, borrowed, loaded, dense] = branches(register(`ptrtoint ptr ${slot} to i1`),
					() => slot, () => checkedElement(elem, slot).operand);
				input = { ...elem, operand: register(`phi ptr [ ${address}, %${borrowed} ], [ ${loaded}, %${dense} ]`) };
			} else input = checkedElement(elem, slot);
			retain(input);
			return track(input);
		}

		function storedElement(input: Node, elem: Shape): Value {
			const target = elem.heap;
			if (input.kind === 'data' && target?.family === 'data' && hasHandle(target) && !widerLiteral(input, target))
				return record(input, target);
			return expr(input);
		}

		function checkBufferIndex(first: Value, index: string, len: string, op: string | undefined): void {
			if (op !== 'set') trapIf(register(`icmp uge i32 ${index}, ${len}`));
			else {
				const past = register(`icmp ugt i32 ${index}, ${len}`);
				const full = register(`icmp uge i32 ${index}, ${length(first, true)}`);
				trapIf(register(`or i1 ${past}, ${full}`));
			}
		}

		function slotBit(ir: string, data: string, len: string, index: string) {
			const map = register(`getelementptr ${ir}, ptr ${data}, i32 ${len}`);
			const address = register(`getelementptr i8, ptr ${map}, i32 ${register(`lshr i32 ${index}, 3`)}`);
			const shift = register(`trunc i32 ${register(`and i32 ${index}, 7`)} to i8`);
			const mask = register(`shl i8 1, ${shift}`);
			const bits = register(`load i8, ptr ${address}`);
			const bit = register(`and i8 ${bits}, ${mask}`);
			return { bit, bits, address, mask };
		}

		function sparseOperation(node: Node, op: string | undefined, elem: Shape, data: string, len: string, index: string, input?: Value): Value | undefined {
			const ir = slotType(elem, node);
			const { bit, bits, address, mask } = slotBit(ir, data, len, index);
			if (op === 'occupied') return value('i1', `icmp ne i8 ${bit}, 0`);
			const slot = register(`getelementptr ${ir}, ptr ${data}, i32 ${index}`);
			if (op === 'get' || op === 'extract') {
				trapIf(register(`icmp eq i8 ${bit}, 0`));
				if (op === 'get') return slotValue(elem, slot, node, false);
				instruction(`store i8 ${register(`xor i8 ${bits}, ${bit}`)}, ptr ${address}`);
				const result = slotValue(elem, slot, node, true);
				return result.slots ? result : track(result);
			}
			const drop = slotDrop(elem, node);
			if (drop !== 'null') branches(register(`icmp ne i8 ${bit}, 0`),
				() => instruction(`call void ${drop}(ptr ${slot})`), () => {});
			if (op === 'set' && input) storeSlot(input, elem, slot, node);
			else if (op !== 'unset') return unsupported(node);
			const update = op === 'set' ? `or i8 ${bits}, ${mask}` : `xor i8 ${bits}, ${bit}`;
			instruction(`store i8 ${register(update)}, ptr ${address}`);
		}

		function bufferLength(first: Value, type?: CheckedAstType): Value {
			if (first.type !== 'ptr') return { type: 'i32', operand: '1' };
			return { type: 'i32', operand: type?.family === 'data'
				? String(Object.keys(recordFields(type)).length) : length(first) };
		}

		function windowAddress(node: Node, elem: Shape, data: string, index: string) {
			const address = (ir: string) => register(`getelementptr ${ir}, ptr ${data}, i32 ${index}`);
			const dense = address(memoryType(elem));
			if (!windows || !inline || !inlineFields(elem, node)) return dense;
			const sparse = address(slotType(elem, node));
			return register(`select i1 ${register(`ptrtoint ptr ${data} to i1`)}, ptr ${sparse}, ptr ${dense}`);
		}

		function borrowWindow(node: Node, result: CheckedAstType | undefined, first: Value, elem: Shape, index: string, len: string, third?: Value): Value {
			if (!third || !result) return unsupported(node);
			const end = scalarArgument(third, 'i32', node);
			const reversed = register(`icmp ugt i32 ${index}, ${end}`);
			const past = register(`icmp ugt i32 ${end}, ${len}`);
			trapIf(register(`or i1 ${reversed}, ${past}`));
			const extent = register(`sub i32 ${end}, ${index}`);
			const base = bufferData(first);
			if (first.heap?.storage === 'sparse') {
				const ir = slotType(elem, node);
				checkLiveRange(extent, offset => {
					const { bit } = slotBit(ir, base, len, register(`add i32 ${index}, ${offset}`));
					trapIf(register(`icmp eq i8 ${bit}, 0`));
				});
				const slot = register(`getelementptr ${ir}, ptr ${base}, i32 ${index}`);
				const data = inlineFields(elem, node) ? slotValue(elem, slot, node, false).operand : slot;
				return { ...first, heap: { ...result, elem: first.heap.elem }, view: true, data, extent };
			}
			const data = windowAddress(node, elem, base, index);
			if (hasResource(elem)) {
				const check = () => checkLiveRange(extent, i =>
					checkedElement(elem, register(`getelementptr ${memoryType(elem)}, ptr ${data}, i32 ${i}`)));
				if (inline && inlineFields(elem, node)) branches(register(`ptrtoint ptr ${data} to i1`), () => {}, check);
				else check();
			}
			return { ...first, view: true, data, extent };
		}

		function bufferOperation(node: Node, bound: CheckedCall<Node>, args: readonly Value[], assigned?: Node): Value | undefined {
			const [first, second, third] = args;
			if (!first) return unsupported(node);
			const op = bound.intrinsic?.name;
			const type = first.heap ?? bound.inputs?.[0];
			if (op === 'length') return bufferLength(first, type);
			if (op === 'capacity') return { type: 'i32', operand: length(first, true) };
			if (!second) return unsupported(node);
			const elem = slotShape(type, bound, node);
			const pointer = operand(first, 'ptr', node);
			const len = length(first);
			const ir = memoryType(elem);
			if (op === 'transfer') {
				const destination = operand(second, 'ptr', node);
				const invalid = register(`icmp eq ptr ${pointer}, ${destination}`);
				const occupied = register(`icmp ne i32 ${length(second)}, 0`);
				const small = register(`icmp ugt i32 ${len}, ${length(second, true)}`);
				trapIf(register(`or i1 ${invalid}, ${register(`or i1 ${occupied}, ${small}`)}`));
				const bytes = bufferBytes(ir, len);
				copyBytes(payload(destination), payload(pointer), bytes);
				instruction(`store i32 ${len}, ptr ${header(destination)}`);
				instruction(`store i32 0, ptr ${header(pointer)}`);
				return second;
			}
			const index = scalarArgument(second, 'i32', node);
			if (op === 'window') return borrowWindow(node, bound.intrinsic?.returnType, first, elem, index, len, third);
			checkBufferIndex(first, index, len, op);
			const input = assigned ? storedElement(assigned, elem) : third;
			if (type?.storage === 'sparse')
				return sparseOperation(node, op, elem, payload(pointer), len, index, input);
			if (op === 'get') return readElement(elem, windowAddress(node, elem, bufferData(first), index), node);
			const slot = register(`getelementptr ${ir}, ptr ${bufferData(first)}, i32 ${index}`);
			const previous = hasHeap(elem) ? heapPointer(loadMember(elem, slot)) : undefined;
			if (op === 'unset') instruction(`store ${ir} zeroinitializer, ptr ${slot}${memberAlignment(elem)}`);
			else if (op === 'set' && input) storeMember(input, elem, slot, node);
			else return unsupported(node);
			if (previous !== undefined) instruction(`call void @gb.release(ptr ${previous})`);
			if (op === 'unset') return;
			const append = register(`icmp eq i32 ${index}, ${len}`);
			const next = register(`add i32 ${len}, ${register(`zext i1 ${append} to i32`)}`);
			instruction(`store i32 ${next}, ptr ${header(pointer)}`);
		}

		function compareStrings(left: Value, right: Value, equal: boolean): Value {
			const lhs = length(left), rhs = length(right);
			const sameLength = register(`icmp eq i32 ${lhs}, ${rhs}`);
			const nonempty = register(`icmp ne i32 ${lhs}, 0`);
			const test = register(`and i1 ${sameLength}, ${nonempty}`);
			const [match, compared, , skipped] = branches<string | void>(test, () => {
				runtime.add('declare i32 @memcmp(ptr, ptr, i64)');
				const size = register(`zext i32 ${lhs} to i64`);
				const result = register(`call i32 @memcmp(ptr ${payload(left.operand)}, ptr ${payload(right.operand)}, i64 ${size})`);
				return register(`icmp eq i32 ${result}, 0`);
			}, () => {});
			const result = value('i1', `phi i1 [ ${match}, %${compared} ], [ ${sameLength}, %${skipped} ]`);
			return equal ? result : value('i1', `xor i1 ${result.operand}, true`);
		}

		function compareHeap(left: Value, right: Value, operation: typeof comparisons[keyof typeof comparisons], node: Node): Value {
			if (right.type !== 'ptr' || (operation !== 'eq' && operation !== 'ne')) return unsupported(node);
			const aggregate = [left, right].some(input => input.heap?.family === 'data' || input.heap?.family === 'buffer');
			return aggregate ? value('i1', `icmp ${operation} ptr ${left.operand}, ${right.operand}`)
				: compareStrings(left, right, operation === 'eq');
		}

		function compare(node: Nodes[keyof typeof comparisons]): Value {
			const [left, right] = node.children;
			const lhs = expr(left), rhs = expr(right);
			const opcode = comparisons[node.kind];
			if (lhs.tag !== undefined || rhs.tag !== undefined) return unsupported(node);
			if (lhs.type === 'ptr') return compareHeap(lhs, rhs, opcode, node);
			if (lhs.type === 'i1' && (opcode === 'eq' || opcode === 'ne'))
				return value('i1', `icmp ${opcode} i1 ${lhs.operand}, ${operand(rhs, 'i1', right)}`);
			const numeric = facts?.comparisons.get(node) ?? node.comparison;
			const type = scalar(numeric?.floatType) ?? (isFloat(lhs.type) || isFloat(rhs.type)
				? 'double' : numeric?.wide ? 'i64' : integerType(lhs, rhs, node));
			const useFloat = isFloat(type);
			const first = coerce(lhs, type, left), second = coerce(rhs, type, right);
			const prefix = useFloat ? (opcode === 'ne' ? 'u' : 'o')
				: opcode === 'eq' || opcode === 'ne' ? ''
				: numeric?.unsigned ? 'u' : 's';
			return value('i1', `${useFloat ? 'fcmp' : 'icmp'} ${prefix}${opcode} ${type} ${first}, ${second}`);
		}

		function truncateFloat(node: Nodes['call'], input: Value, type: Integer, conversion: NumericConversionRange, target: CheckedAstType): Value {
			const { checked, minimum, maximum } = conversion;
			const number = coerce(input, 'double', node);
			const wide = irType(type) === 'i64';
			const unsigned = isUnsigned(type);
			const magnitude = wide ? 2 ** 63 : 2 ** 31;
			const physicalMinimum = unsigned ? -1 : wide ? -magnitude : -magnitude - 1;
			const lowerPredicate = checked || (wide && !unsigned) ? 'oge' : 'ogt';
			const lower = register(`fcmp ${lowerPredicate} double ${number}, ${floatConstant(checked ? minimum : physicalMinimum)}`);
			const upper = register(`fcmp olt double ${number}, ${floatConstant(checked ? maximum : magnitude * (unsigned ? 2 : 1))}`);
			const valid = register(`and i1 ${lower}, ${upper}`);
			const opcode = unsigned ? 'fptoui' : 'fptosi';
			const success = () => narrow({ type, operand: cast(input, type, opcode) }, type, target);
			if (!checked) {
				trapIf(register(`xor i1 ${valid}, true`));
				return success();
			}
			const result = shape(facts?.types.get(node), node);
			const overflow = result.variants?.find(variant => variant.heap?.name === 'NumericOverflow')?.heap ?? unsupported(node);
			return branch(valid, success, () => fallibleError(node, overflow, result, `${target.name} conversion`), node, result);
		}

		function narrow(input: Value, type: Representation, target: CheckedAstType): Value {
			if (target.size !== 1 && target.size !== 2) return input;
			const ir = `i${target.size * 8}`;
			const bits = register(`trunc i32 ${input.operand} to ${ir}`);
			return { ...input, operand: register(`${isUnsigned(type) ? 'zext' : 'sext'} ${ir} ${bits} to i32`) };
		}

		function convert(node: Nodes['call'], argument: Node, target: CheckedAstType, range: NumericConversionRange | undefined): Value {
			const type = scalar(target);
			const input = expr(argument);
			if (!type || type === 'ptr' || type === 'i1' || input.type === 'i1' || input.tag !== undefined) return unsupported(node);
			return isFloat(input.type) && !isFloat(type)
				? range ? truncateFloat(node, input, type, range, target) : unsupported(node)
				: narrow({ type, operand: coerce(input, type, argument, true) }, type, target);
		}

		function label(name: string) {
			block = name;
			lines.push(`${name}:`);
		}

		function flushOutput(): void {
			if (target === 'wasm32') return;
			runtime.add(emptyFlush);
			instruction('call void @gb.flush()');
		}

		function trapIf(test: string): void {
			const id = nextBlock++;
			const trap = `trap${id}`, resume = `resume${id}`;
			runtime.add('declare void @llvm.trap()');
			instruction(`br i1 ${test}, label %${trap}, label %${resume}`);
			label(trap);
			flushOutput();
			cleanup();
			if (target === 'native') {
				runtime.add('declare i32 @fflush(ptr)');
				instruction('call i32 @fflush(ptr null)');
			}
			instruction('call void @llvm.trap()');
			instruction('unreachable');
			label(resume);
		}

		function branches<T>(test: string, yes: () => T, no: () => T): readonly [T, string, T, string] {
			const id = nextBlock++;
			const onTrue = `then${id}`, onFalse = `else${id}`, join = `join${id}`;
			instruction(`br i1 ${test}, label %${onTrue}, label %${onFalse}`);
			label(onTrue);
			const lhs = yes();
			const leftBlock = block;
			instruction(`br label %${join}`);
			label(onFalse);
			const rhs = no();
			const rightBlock = block;
			instruction(`br label %${join}`);
			label(join);
			return [lhs, leftBlock, rhs, rightBlock];
		}

		function joinSlots(left: string[], leftBlock: string, right: string[], rightBlock: string): string[] {
			return Array.from({ length: Math.max(left.length, right.length) }, (_, index) => {
				const a = left[index] ?? referenceSlot();
				const b = right[index] ?? referenceSlot();
				return register(`phi ptr [ ${a}, %${leftBlock} ], [ ${b}, %${rightBlock} ]`);
			});
		}

		function branch(test: string, yes: () => Value, no: () => Value, node: Node, checked = abiShape(facts?.types.get(node))): Value {
			if (checked) checked = carrier(checked);
			if (checked && (checked.variants || hasHeap(checked))) {
				const arm = (input: Value) => {
					const normalized = normalizeShape(input, checked, node);
					return { packed: packNormalized(normalized, checked, node), slots: normalized.slots };
				};
				const [left, leftBlock, right, rightBlock] = branches(test, () => arm(yes()), () => arm(no()));
				const joined = register(`phi ${abiType(checked)} [ ${left.packed}, %${leftBlock} ], [ ${right.packed}, %${rightBlock} ]`);
				const slots = hasResource(checked)
					? joinSlots(left.slots ?? [], leftBlock, right.slots ?? [], rightBlock) : undefined;
				return { ...unpack(checked, joined), slots };
			}
			let type: Representation;
			const [lhs, leftBlock, rhs, rightBlock] = branches(test, () => {
				const lhs = yes();
				type = lhs.type;
				return lhs;
			}, () => {
				const rhs = no();
				return { ...rhs, operand: coerce(rhs, type, node) };
			});
			const result = value(lhs.type, `phi ${irType(lhs.type)} [ ${lhs.operand}, %${leftBlock} ], [ ${rhs.operand}, %${rightBlock} ]`);
			result.heap = checked?.heap ?? lhs.heap;
			result.character = checked?.character ?? lhs.character;
			if (lhs.tag !== undefined || rhs.tag !== undefined) {
				result.tag = register(`phi i8 [ ${lhs.tag ?? 0}, %${leftBlock} ], [ ${rhs.tag ?? 0}, %${rightBlock} ]`);
			}
			return result;
		}

		function call(target: Function<Context>, args: readonly Value[], node: Node, tail = false): Value | undefined {
			if (args.length > target.parameters.length) return unsupported(node);
			const values = target.parameters.flatMap(([, type], index) => {
				if (!type) return [];
				const argument = args[index];
				if (!argument) return unsupported(node);
				return [`${abiType(type)} ${pack(argument, type, node, target.ownedParameters?.[index] ? 'move' : undefined)}`];
			});
			const result = target.result === 'void' ? 'void' : abiType(target.result);
			const invocation = `call ${result} @${target.name}(${values.join(', ')})`;
			if (tail) {
				cleanup();
				if (target !== fn) updateFrame(target, 'replace');
				const kind = target === fn || sameParameters(target) ? 'musttail' : 'tail';
				instruction(`ret ${result} ${register(`${kind} ${invocation}`)}`);
				return;
			}
			const traced = updateFrame(target, 'push');
			const output = target.result !== 'void' ? register(invocation) : undefined;
			if (!output) instruction(invocation);
			if (traced) instruction('call void @gb.trace.pop()');
			if (output && target.result !== 'void') return track(unpack(target.result, output));
		}

		function sameParameters(target: Function<Context>): boolean {
			const types = (fn: Function<Context>) => fn.parameters.flatMap(([, type]) => type ? [abiType(type)] : []);
			const expected = types(fn);
			const actual = types(target);
			return expected.length === actual.length && expected.every((type, index) => type === actual[index]);
		}

		function scalarArgument(operand: Value, type: Scalar, node: Node): string {
			if (operand.tag !== undefined) return unsupported(node);
			return coerce(operand, type, node);
		}

		function floatExtremum(type: Float, operation: 'min' | 'max', left: string, right: string): Value {
			const bits = type === 'float' ? 'i32' : 'i64';
			const leftBits = register(`bitcast ${type} ${left} to ${bits}`);
			const rightBits = register(`bitcast ${type} ${right} to ${bits}`);
			const equalBits = register(`${operation === 'min' ? 'or' : 'and'} ${bits} ${leftBits}, ${rightBits}`);
			const equalValue = register(`bitcast ${bits} ${equalBits} to ${type}`);
			const selectLeft = register(`fcmp ${operation === 'min' ? 'olt' : 'ogt'} ${type} ${left}, ${right}`);
			const extreme = register(`select i1 ${selectLeft}, ${type} ${left}, ${type} ${right}`);
			const equal = register(`fcmp oeq ${type} ${left}, ${right}`);
			const ordered = register(`select i1 ${equal}, ${type} ${equalValue}, ${type} ${extreme}`);
			const unordered = register(`fcmp uno ${type} ${left}, ${right}`);
			return value(type, `select i1 ${unordered}, ${type} ${floatConstant(NaN)}, ${type} ${ordered}`);
		}

		function intrinsic(node: Node, args: readonly Value[], target: Nodes['call']['intrinsic']): Value | undefined {
			const parameter = target?.parameters?.[0]?.type;
			const input = scalar(parameter);
			const result = scalar(target?.returnType);
			if (!input || !result || !parameter?.name || !target?.name?.endsWith(parameter.name)) return;
			const operation = target.name.slice(0, -parameter.name.length);
			return emitIntrinsic(node, args, operation, input, result);
		}

		function emitIntrinsic(
			node: Node,
			args: readonly Value[],
			operation: string,
			input: Scalar,
			result: Scalar,
		): Value | undefined {
			const opcode = numericIntrinsic(input, operation);
			const extremum = isFloat(input) && (operation === 'min' || operation === 'max');
			if (!opcode && !extremum && operation !== 'bits') return;
			const ir = irType(input);
			const operands = args.map(arg => scalarArgument(arg, input, node));
			if (extremum) {
				const [left, right] = operands;
				if (left === undefined || right === undefined) return unsupported(node);
				return floatExtremum(input, operation, left, right);
			}
			if (operation === 'bits') return value(result, `bitcast ${ir} ${operands[0]} to ${irType(result)}`);
			const suffix = input === 'float' ? 'f32' : input === 'double' ? 'f64' : ir;
			const intrinsic = `@llvm.${opcode}.${suffix}`;
			runtime.add(`declare ${ir} ${intrinsic}(${operands.map(() => ir).join(', ')})`);
			return value(result, `call ${ir} ${intrinsic}(${operands.map(operand => `${ir} ${operand}`).join(', ')})`);
		}

		function inScope<T>(scope: Function<Context>, values: readonly (Value | undefined)[], run: () => T): T {
			const previousLocals = locals;
			const previousFacts = facts;
			const previousDollar = dollar;
			const previousFrame = frame;
			locals = new Map();
			frame = scope.frame;
			facts = scope.facts;
			dollar = scope.input ? values[0] : undefined;
			for (const [index, input] of values.entries()) {
				const symbol = scope.parameters[index]?.[0];
				if (symbol && input) locals.set(symbol, input);
			}
			try {
				return run();
			} finally {
				locals = previousLocals;
				facts = previousFacts;
				dollar = previousDollar;
				frame = previousFrame;
			}
		}

		function argumentAt(bound: CheckedCall<Node>, index: number, node: Node): Node {
			return bound.arguments[index] ?? unsupported(node);
		}

		function argumentsFor(bound: CheckedCall<Node>, target: Function<Context> | undefined, node: Node, carrier?: Value, order = bound.evaluationOrder): Value[] {
			if (carrier && !bound.spread && !bound.defaulted.length) return [carrier];
			const values: Value[] = [];
			for (const index of order) {
				if (target && !target.parameters[index]?.[1]) continue;
				const defaulted = bound.defaulted.includes(index);
				if (carrier && !defaulted) {
					values[index] = bound.spread
						? recordMember(carrier, target?.parameters[index]?.[0]?.name ?? bound.intrinsic?.parameters?.[index]?.name, node, index) : carrier;
				} else {
					const expression = argumentAt(bound, index, node);
					values[index] = target && defaulted
						? inScope(target, values, () => expr(expression)) : expr(expression);
				}
			}
			return values;
		}

		function emitBound(
			bound: CheckedCall<Node>,
			node: Node,
			carrier?: Value,
			yieldValue?: (input: Value) => void,
		): Value | undefined {
			if (bound.constant !== undefined) {
				for (const index of bound.evaluationOrder) evaluate(argumentAt(bound, index, node));
				return { type: 'i32', operand: String(bound.constant) };
			}
			const target = bound.target === undefined ? undefined : prepared?.[bound.target];
			const name = bound.intrinsic?.name;
			if (isStringRead(bound))
				return scoped(() => emitBuiltin(bound, node, argumentsFor(bound, target, node, carrier)));
			const delayed = !carrier && (name === 'set' || name === 'simd.store') && !bound.defaulted.length &&
				bound.evaluationOrder.every((slot, index) => slot === index) ? bound.arguments[2] : undefined;
			const args = argumentsFor(bound, target, node, carrier, delayed ? bound.evaluationOrder.slice(0, 2) : bound.evaluationOrder);
			if (target && (target.stream || (yieldValue && facts?.inlinePipelines?.has(node) && !activeStreams.has(target)))) {
				if (!yieldValue) return unsupported(node);
				emitStream(target, args, yieldValue, node);
				return;
			}
			if (target) return call(target, args, node);
			return emitBuiltin(bound, node, args, delayed);
		}

		function processOperation(name: NonNullable<CheckedCall<Node>['process']>, args: readonly Value[], node: Node): Value {
			const [key, output] = args;
			if (name === 'argumentCountHost') {
				if (target === 'wasm32') {
					runtime.add('declare i32 @argumentCountHost() "wasm-import-module"="env" "wasm-import-name"="argumentCountHost"');
					return value('i32', 'call i32 @argumentCountHost()');
				}
				runtime.add(nativeArguments);
				return value('i32', 'load i32, ptr @gb.argc');
			}
			if (!key) return unsupported(node);
			if (name === 'processString') return { ...key, heap: facts?.types.get(node) };
			if (!output) return unsupported(node);
			const data = payload(output.operand);
			if (target === 'wasm32') {
				const env = name === 'environmentHost';
				const types = env ? 'ptr, ptr, ptr, ptr' : 'i32, ptr, ptr';
				runtime.add(`declare i32 @${name}(${types}) "wasm-import-module"="env" "wasm-import-name"="${name}"`);
				const input = env ? `ptr ${header(key.operand)}` : `i32 ${key.operand}`;
				const extra = env ? `, ptr ${payload(key.operand)}` : '';
				return value('i32', `call i32 @${name}(${input}, ptr ${header(output.operand)}${extra}, ptr ${data})`);
			}
			runtime.add('declare void @llvm.memcpy.p0.p0.i64(ptr, ptr, i64, i1)');
			runtime.add(nativeLookup);
			const destination = `ptr ${data}, i32 ${length(output, true)}`;
			if (name === 'environmentHost') {
				runtime.add(memchr);
				runtime.add(nativeEnvironment);
				return value('i32', `call i32 @gb.environment(ptr ${payload(key.operand)}, i32 ${length(key)}, ${destination})`);
			}
			runtime.add(nativeArguments);
			const argv = register('load ptr, ptr @gb.argv');
			const index = register(`add i32 ${key.operand}, 1`);
			const slot = register(`getelementptr ptr, ptr ${argv}, i32 ${index}`);
			const argument = register(`load ptr, ptr ${slot}`);
			return value('i32', `call i32 @gb.lookup(ptr ${argument}, ${destination})`);
		}

		function emitClock(clock: NonNullable<CheckedCall<Node>['clock']>): Value {
			const wall = clock === 'wallHost';
			if (target === 'wasm32') {
				const name = wall ? 'wallHost' : 'monotonicMilliseconds';
				runtime.add(`declare double @${name}() "wasm-import-module"="env" "wasm-import-name"="${name}"`);
				return value('double', `call double @${name}()`);
			}
			if (nativeOS !== 'linux' && nativeOS !== 'darwin')
				return { type: 'double', operand: '-1.0' };
			const id = wall ? 0 : nativeOS === 'darwin' ? 6 : 1;
			runtime.add(nativeClock);
			return value('double', `call double @gb.clock(i32 ${id})`);
		}

		function acquisitionEnabled(name: Acquisition, enabled: boolean) {
			return enabled && (name === 'pipeHost' || !entry?.testMode);
		}

		function streamRoutes(node: Node, args: readonly Value[]): string {
			const routes = storage('[3 x i32]');
			for (let i = 0; i < 3; i++) {
				const mode = args[6 + i] ?? unsupported(node);
				const route = args[9 + i] ?? unsupported(node);
				const redirect = register(`icmp eq i32 ${mode.operand}, 0`);
				const fd = branch(redirect, () => {
					const pointer = register(`inttoptr i64 ${route.operand} to ptr`);
					const raw = register(`load i32, ptr ${payload(pointer)}`);
					return value('i32', `select i1 ${register(`icmp slt i32 ${raw}, 0`)}, i32 -4, i32 ${raw}`);
				}, () => mode, node, { type: 'i32' });
				const to = register(`getelementptr i32, ptr ${routes}, i32 ${i}`);
				instruction(`store i32 ${fd.operand}, ptr ${to}`);
			}
			return routes;
		}

		function emitAcquisition(node: Node, enabled: boolean, name: Acquisition, args: readonly Value[]): Value {
			const result = shape(facts?.types.get(node), node);
			const variant = (name: string) => result.variants?.find(item => item.heap?.name === name)?.heap ?? unsupported(node);
			const oom = variant('OutOfMemory');
			if (!enabled) return fallibleError(node, variant('Unsupported'), result);
			runtime.add(nativeHandle);

			function acquire(box: Value, previous: Value[], success: () => Value): Value {
				return branch(register(`icmp eq ptr ${box.operand}, null`), () => {
					for (const cell of previous) instruction(`call void @gb.release(ptr ${cell.operand})`);
					return staticOom(node, oom);
				}, success, node, result);
			}

			function endpoint(handle: CheckedAstType, previous: Value[], next: (cell: Value) => Value): Value {
				const bound = name === 'unixBindHost';
				const cell = allocate(handle, bound ? 8 + 108 : 4, bound ? 108 : 0, 0, '@gb.drop.handle', true);
				return acquire(cell, previous, () => {
					instruction(`store i32 -1, ptr ${payload(cell.operand)}`);
					return next(cell);
				});
			}

			if (name === 'takeStreamHost') return takeStream();

			function takeStream(): Value {
				const [child, index] = args;
				if (!child || !index) return unsupported(node);
				const offset = register(`add i32 ${index.operand}, 4`);
				const slot = register(`getelementptr i32, ptr ${payload(child.operand)}, i32 ${offset}`);
				const fd = register(`load i32, ptr ${slot}`);
				function transfer(cell: Value): Value {
					instruction(`store i32 ${fd}, ptr ${payload(cell.operand)}`);
					instruction(`store i32 -1, ptr ${slot}`);
					return track(cell);
				}
				return branch(register(`icmp sge i32 ${fd}, 0`),
					() => endpoint(variant('NativeHandle'), [], transfer),
					() => fallibleError(node, variant('Closed'), result), node, result);
			}

			if (name === 'spawnHost') {
				const [path, argv, cwd, env, inherit, managed] = args;
				if (!path || !argv || !cwd || !env || !inherit || !managed) return unsupported(node);
				useNativePath();
				useChild();
				runtime.add('declare i64 @read(i32, ptr, i64)').add('declare i64 @write(i32, ptr, i64)');
				runtime.add(pipeRuntime);
				runtime.add(nativeOpen).add(nonblockingRuntime).add(launchRuntime(nativePath, closeOnExec, darwin));
				function launchError(pid: string) {
					const error = (kind: string) => fallibleError(node, variant(kind), result);
					const memory = () => staticOom(node, oom);
					const unsupportedLaunch = () => error('Unsupported');
					const ioError = () => error('IoError');
					const io = () => branch(register(`icmp eq i32 ${pid}, -1`), unsupportedLaunch, ioError, node, result);
					const failure = () => branch(register(`icmp eq i32 ${pid}, -4`), memory, io, node, result);
					return branch(register(`icmp eq i32 ${pid}, -2`), () => error('InvalidRange'), failure, node, result);
				}
				const routes = streamRoutes(node, args);
				const child = allocate(variant('Child'), 28, 0, 0, '@gb.drop.child', true);
				return acquire(child, [], () => {
					const slot = payload(child.operand);
					const streams = register(`getelementptr i32, ptr ${slot}, i32 4`);
					instruction(`store [3 x i32] [i32 -1, i32 -1, i32 -1], ptr ${streams}`);
					const pid = register(`call i32 @gb.spawn(ptr ${path.operand}, ptr ${bufferData(argv)}, i32 ${length(argv)}, ptr ${cwd.operand}, i32 ${length(cwd)}, ptr ${bufferData(env)}, i32 ${length(env)}, i32 ${inherit.operand}, i32 ${managed.operand}, ptr ${slot}, ptr ${routes}, ptr ${streams})`);
					instruction(`store i32 ${pid}, ptr ${slot}`);
					return branch(register(`icmp sgt i32 ${pid}, 0`), () => track(child), () => {
						instruction(`call void @gb.release(ptr ${child.operand})`);
						return launchError(pid);
					}, node, result);
				});
			}

			if (name !== 'pipeHost') {
				const input = args[0] ?? unsupported(node);
				const handle = variant(name === 'bindHost' || name === 'unixBindHost' ? 'Listener' : name === 'connectHost' ? 'Pending' : 'NativeHandle');
				if (!recordFields(handle).__handle) return unsupported(node);
				runtime.add(errnoDeclaration);
				const error = (kind: string) => fallibleError(node, variant(kind), result);
				function failed(fd: string): Value {
					const failure = () => error('IoError');
					const missing = () => error('Unsupported');
					if (name === 'watchHost') return branch(register(`icmp eq i32 ${fd}, -1`), missing, failure, node, result);
					if (name !== 'tryLockHost') return { type: 'i32', operand: fd };
					const busy = () => error('Busy');
					const io = () => branch(register(`icmp eq i32 ${fd}, -5`), busy, failure, node, result);
					return branch(register(`icmp eq i32 ${fd}, -2`), () => error('InvalidRange'), io, node, result);
				}
				return endpoint(handle, [], cell => {
					const source = name === 'signalsHost' ? '' : payload(input.operand);
					let fd: string;
					switch (name) {
						case 'watchHost':
							useChild();
							fd = register(`call i32 @gb.watch(ptr ${source})`);
							break;
						case 'signalsHost':
							useQueue();
							runtime.add(nativeSignalOwner);
							if (darwin) runtime.add(darwinAction).add(darwinSignals);
							else runtime.add(nativeSignalMask).add(nativeSignals);
							fd = register(`call i32 @gb.signals(ptr ${cell.operand}, i32 ${input.operand}, i32 ${scalarArgument(args[1] ?? unsupported(node), 'i32', node)})`);
							break;
						case 'tryLockHost':
							useNativePath();
							runtime.add(nativeOpen).add(nativeLock(closeOnExec));
							fd = register(`call i32 @gb.tryLock(ptr ${source}, i32 ${length(input)})`);
							break;
						case 'unixBindHost': case 'unixConnectHost': {
							const operation = name === 'unixBindHost' ? 'bind' : 'connect';
							useNativePath();
							useSocket(operation);
							runtime.add(nativeUnixSocket(closeOnExec));
							runtime.add(nativeUnixOperation(operation));
							if (operation === 'bind') runtime.add(nativeFcntl).add(nativeUnixCleanup);
							fd = register(`call i32 @gb.unix.${operation}(ptr ${source}, i32 ${length(input)}, ptr ${payload(cell.operand)})`);
							break;
						}
						case 'bindHost': case 'connectHost': {
							const port = args[1] ?? unsupported(node);
							const operation = name === 'bindHost' ? 'bind' : 'connect';
							useNativePath();
							useSocket(operation);
							runtime.add(nativeSocket(closeOnExec));
							runtime.add(nativeSocketOperation(operation));
							fd = register(`call i32 @gb.${operation}(ptr ${source}, i32 ${length(input)}, i32 ${port.operand})`);
							break;
						}
						case 'acceptHost':
							runtime.add(nativeAccept(closeOnExec));
							fd = register(`call i32 @gb.accept(i32 ${register(`load i32, ptr ${source}`)})`);
							break;
						case 'connectedHost':
							fd = register(`load i32, ptr ${source}`);
							instruction(`store i32 -1, ptr ${source}`);
							break;
					}
					return branch(register(`icmp sge i32 ${fd}, 0`), () => {
						instruction(`store i32 ${fd}, ptr ${payload(cell.operand)}`);
						return track(cell);
					}, () => {
						instruction(`call void @gb.release(ptr ${cell.operand})`);
						return failed(fd);
					}, node, result);
				});
			}

			const pair = variant('Pair');
			const members = recordFields(pair);
			const handle = members.reader?.type ?? unsupported(node);
			if (!recordFields(handle).__handle || !recordFields(members.writer?.type).__handle) return unsupported(node);
			runtime.add('declare i32 @pipe2(ptr, i32)');

			function open(box: Value, cells: Value[]): Value {
				const fds = storage('[2 x i32]');

				const status = register(`call i32 @pipe2(ptr ${fds}, i32 ${closeOnExec})`);
				return branch(register(`icmp ne i32 ${status}, 0`), () => {
					instruction(`call void @gb.release(ptr ${box.operand})`);
					return fallibleError(node, variant('IoError'), result);
				}, () => {
					for (const [index, cell] of cells.entries()) {
						const slot = register(`getelementptr i32, ptr ${fds}, i32 ${index}`);
						const fd = register(`load i32, ptr ${slot}`);
						instruction(`store i32 ${fd}, ptr ${payload(cell.operand)}`);
					}
					return track(box);
				}, node, result);
			}

			function createPair(reader: Value, writer: Value): Value {
				const { result: box, fields, layout, data } = allocateRecord(pair, node, true);
				const cells = [reader, writer];
				return acquire(box, cells, () => {
					for (const [index, [key]] of fields.entries()) {
						const cell = key === 'reader' ? reader : key === 'writer' ? writer : unsupported(node);
						instruction(`store ptr ${cell.operand}, ptr ${fieldAddress(layout, data, index)}`);
					}
					return open(box, cells);
				});
			}

			return endpoint(handle, [], reader => endpoint(handle, [reader], writer => createPair(reader, writer)));
		}

		function pollLayout(node: Node, handle: Value): string {
			const elem = handle.heap?.elem;
			if (handle.heap?.family !== 'buffer' || !elem) return unsupported(node);
			const { fields, layout } = recordLayout(elem, node);
			if (layout !== pollEntryLayout || fields.map(([key]) => key).join() !== 'handle,events,ready' ||
				!fields[0]?.[1].variants?.every(v => recordFields(v.heap).__handle)) return unsupported(node);
			return layout;
		}

		function updateInterest(node: Node, entries: Value, args: readonly Value[]): Value {
			const layout = pollLayout(node, entries);
			const [, offset, events] = args;
			if (!offset || !events) return unsupported(node);
			const index = scalarArgument(offset, 'i32', node);
			checkBufferIndex(entries, index, length(entries), 'get');
			const slot = register(`getelementptr ptr, ptr ${payload(entries.operand)}, i32 ${index}`);
			const row = register(`load ptr, ptr ${slot}`);
			trapIf(register(`icmp eq ptr ${row}, null`));
			const data = payload(row);
			const field = (i: number) => register(`getelementptr ${layout}, ptr ${data}, i32 0, i32 ${i}`);
			instruction(`store i32 ${scalarArgument(events, 'i32', node)}, ptr ${field(1)}`);
			instruction(`store i32 0, ptr ${field(2)}`);
			return { type: 'i32', operand: '0' };
		}

		function emitPoll(node: Node, handle: Value, timeout: Value | undefined): Value {
			pollLayout(node, handle);
			if (!timeout) return unsupported(node);
			runtime.add('declare ptr @malloc(i64)');
			runtime.add(errnoDeclaration);
			runtime.add(nativePoll(errno, darwin));
			return value('i32', `call i32 @gb.poll(ptr ${payload(handle.operand)}, i32 ${length(handle)}, i32 ${scalarArgument(timeout, 'i32', node)})`);
		}

		function emitChild(node: Node, handle: Value, args: readonly Value[], signal: boolean): Value {
			if (entry?.testMode) return { type: 'i32', operand: '-1' };
			useChild();
			const slot = payload(handle.operand);
			const argument = args[1]?.operand ?? unsupported(node);
			return value('i32', signal
				? `call i32 @gb.signal(ptr ${slot}, i32 ${argument}, i32 ${args[2]?.operand ?? unsupported(node)})`
				: `call i32 @gb.wait(ptr ${slot}, i32 ${argument})`);
		}

		function emitResource(name: NonNullable<CheckedCall<Node>['resource']>, node: Node, args: readonly Value[]): Value {
			const [handle] = args;
			const enabled = enabledResource(name);
			if (isAcquisition(name))
				return emitAcquisition(node, acquisitionEnabled(name, enabled), name, args);
			if (!enabled) return { type: 'i32', operand: '-1' };
			if (!handle) return unsupported(node);
			runtime.add(referenceRuntime);
			if (name === 'signalHost' || name === 'waitHost') return emitChild(node, handle, args, name === 'signalHost');
			if (name === 'updateInterestHost') return updateInterest(node, handle, args);
			if (name === 'pollHost') return emitPoll(node, handle, args[1]);
			if (name === 'closeHost') {
				runtime.add(nativeHandle);
				const pointer = handle.variants ? register(`inttoptr i64 ${handle.operand} to ptr`) : handle.operand;
				return value('i32', `call i32 @gb.close(ptr ${pointer})`);
			}
			const fd = register(`load i32, ptr ${payload(handle.operand)}`);
			switch (name) {
				case 'listenHost': {
					const backlog = args[1] ?? unsupported(node);
					if (entry?.testMode) return { type: 'i32', operand: '-1' };
					runtime.add('declare i32 @listen(i32, i32)');
					return value('i32', `call i32 @listen(i32 ${fd}, i32 ${backlog.operand})`);
				}
				case 'finishHost': case 'peerHost': case 'localPortHost':
					if (entry?.testMode) return { type: 'i32', operand: '-1' };
					runtime.add(errnoDeclaration);
					runtime.add(name === 'localPortHost' ? nativeLocalPort : name === 'peerHost' ? nativePeer : nativeFinish);
					return value('i32', `call i32 @gb.${name}(i32 ${fd})`);
				case 'readSignalHost':
					runtime.add(nativeSignalOwner).add(nativeReadSignal(darwin));
					if (darwin) {
						useQueue();
						runtime.add(errnoDeclaration);
					} else useTransfer('read');
					return value('i32', `call i32 @gb.readSignal(ptr ${handle.operand}, i32 ${fd})`);
				case 'checkHost':
					return value('i32', `select i1 ${register(`icmp eq i32 ${fd}, -1`)}, i32 -2, i32 0`);
				case 'nonblockingHost':
					runtime.add(nativeFcntl).add(nonblockingRuntime);
					return value('i32', `call i32 @gb.nonblocking(i32 ${fd})`);
				case 'readIntoHost': case 'writeFromHost':
					return emitTransfer(name === 'readIntoHost' ? 'read' : 'write', node, fd, args);
				default:
					throw new Error(`Unhandled resource: ${name satisfies never}`);
			}
		}

		function useTransfer(op: 'read' | 'write') {
			runtime.add(`declare i64 @${op}(i32, ptr, i64)`);
			runtime.add(errnoDeclaration);
			if (op === 'write') {
				if (darwin) runtime.add(darwinAction).add(darwinGuard);
				else runtime.add(nativeSignalMask).add(nativePipeGuard);
			}
			runtime.add(nativeTransfer(op, errno, darwin ? 35 : 11));
		}

		function emitTransfer(op: 'read' | 'write', node: Node, fd: string, args: readonly Value[]): Value {
			const [, bytes, offset, count] = args;
			if (bytes?.heap?.family !== 'buffer' || bytes.heap.elem?.name !== 'Uint8' || !offset || !count)
				return unsupported(node);
			useTransfer(op);
			return value('i32', `call i32 @gb.${op}.once(i32 ${fd}, ptr ${bufferData(bytes)}, i32 ${length(bytes)}, i32 ${offset.operand}, i32 ${count.operand})`);
		}

		function useSocket(operation: 'bind' | 'connect') {
			runtime.add('declare i32 @socket(i32, i32, i32)');
			runtime.add(`declare i32 @${operation}(i32, ptr, i32)`);
		}

		function useNativePath() {
			runtime.add(referenceRuntime);
			runtime.add('declare void @llvm.memcpy.p0.p0.i64(ptr, ptr, i64, i1)');
			runtime.add(memchr);
			runtime.add('declare ptr @malloc(i64)');
		}

		function emitFileHost(name: NonNullable<CheckedCall<Node>['file']>, path: Value, bytes: Value): Value {
			const source = payload(path.operand);
			if (target === 'native' && entry?.testMode) {
				runtime.add(memchr);
				const size = register(`zext i32 ${length(path)} to i64`);
				const nul = register(`call ptr @memchr(ptr ${source}, i32 0, i64 ${size})`);
				const valid = register(`icmp eq ptr ${nul}, null`);
				return value('i32', `select i1 ${valid}, i32 -1, i32 -2`);
			}
			const data = bufferData(bytes);
			const pointer = bufferHeader(bytes);
			if (target === 'wasm32') {
				runtime.add(`declare i32 @${name}(ptr, ptr, ptr, ptr) "wasm-import-module"="env" "wasm-import-name"="${name}"`);
				return value('i32', `call i32 @${name}(ptr ${header(path.operand)}, ptr ${pointer}, ptr ${source}, ptr ${data})`);
			}
			useNativePath();
			runtime.add(nativeFile);
			const read = name === 'readFileHost';
			const count = register(`call i32 @gb.file(ptr ${source}, i32 ${length(path)}, ptr ${data}, i32 ${length(bytes, read)}, i1 ${read})`);
			if (read) branches(register(`icmp sge i32 ${count}, 0`),
				() => instruction(`store i32 ${count}, ptr ${pointer}`), () => {});
			return { type: 'i32', operand: count };
		}

		function emitByteHost(stream: NonNullable<CheckedCall<Node>['stream']>, node: Node, buffer?: Value): Value {
			if (!buffer || buffer.heap?.family !== 'buffer' || buffer.heap.elem?.name !== 'Uint8')
				return unsupported(node);
			if (target === 'native' && entry?.testMode && stream === 'stdoutHost') {
				const empty = register(`icmp eq i32 ${length(buffer)}, 0`);
				return value('i32', `select i1 ${empty}, i32 0, i32 -1`);
			}
			const data = bufferData(buffer);
			if (target === 'wasm32') {
				const name = stream;
				runtime.add(`declare i32 @${name}(ptr, ptr) "wasm-import-module"="env" "wasm-import-name"="${name}"`);
				return value('i32', `call i32 @${name}(ptr ${bufferHeader(buffer)}, ptr ${data})`);
			}
			if (stream === 'randomHost') {
				runtime.add(nativeRandom);
				return value('i32', `call i32 @gb.random(ptr ${data}, i32 ${length(buffer)})`);
			}
			flushOutput();
			if (stream === 'stdinHost') {
				runtime.add('declare i64 @read(i32, ptr, i64)');
				const size = register(`zext i32 ${length(buffer, true)} to i64`);
				const read = register(`call i64 @read(i32 0, ptr ${data}, i64 ${size})`);
				const count = register(`trunc i64 ${read} to i32`);
				const valid = register(`icmp ule i64 ${read}, ${size}`);
				branches(valid, () => instruction(`store i32 ${count}, ptr ${header(buffer.operand)}`), () => {});
				return value('i32', `select i1 ${valid}, i32 ${count}, i32 -3`);
			}
			runtime.add('declare i64 @write(i32, ptr, i64)');
			runtime.add(nativeWrite);
			return value('i32', `call i32 @gb.write(i32 ${stream === 'stdoutHost' ? 1 : 2}, ptr ${data}, i32 ${length(buffer)})`);
		}

		function emitBuiltin(bound: CheckedCall<Node>, node: Node, args: readonly Value[], delayed?: Node): Value | undefined {
			if (bound.process) return processOperation(bound.process, args, node);
			if (bound.clock) return emitClock(bound.clock);
			if (bound.resource) return emitResource(bound.resource, node, args);
			if (bound.file) return emitFileHost(bound.file, args[0] ?? unsupported(node), args[1] ?? unsupported(node));
			if (bound.stream) return emitByteHost(bound.stream, node, args[0]);
			if (bound.output) {
				emitOutput(args[0] ?? unsupported(node), node);
				return;
			}
			if (bound.exit) {
				const exit = target === 'wasm32' ? 'exitHost' : 'exit';
				runtime.add(target === 'wasm32'
					? 'declare void @exitHost(i32) noreturn "wasm-import-module"="env" "wasm-import-name"="exitHost"'
					: 'declare void @exit(i32) noreturn');
				cleanup();
				const code = scalarArgument(args[0] ?? unsupported(node), 'i32', node);
				instruction(`call void @${exit}(i32 ${entry?.testMode ? 1 : code})`);
				instruction('unreachable');
				label(`after.exit${nextBlock++}`);
				return;
			}
			const name = bound.intrinsic?.name;
			switch (name) {
				case 'origin': case 'frames': case 'frameAt': case 'stack':
					return traceOperation(name, args, node);
				case 'out_buffer':
					emitOutput(args[0] ?? unsupported(node), node);
					return;
				case 'equalMask':
					return equalMask(args, node);
				case 'simd.sum':
					return args[0] ? vectorSum(args[0], node) : unsupported(node);
				case 'simd.store':
					return vectorStore(args, node, delayed);
				case 'length': case 'capacity': case 'window': case 'get': case 'set': case 'unset': case 'extract': case 'occupied': case 'transfer':
					return bufferOperation(node, bound, args, delayed);
				default:
					return intrinsic(node, args, bound.intrinsic) ?? unsupported(node);
			}
		}

		function construct(node: Nodes['call'], arg: Node): Value {
			const target = facts?.types.get(node);
			if (target?.family === 'vector') return vectorConstructor(arg, node, target);
			if (arg.kind === ',') return unsupported(node);
			if (target?.family === 'buffer') return buffer(target, expr(arg), node);
			if (target?.family === 'string') return asString(expr(arg), arg, facts?.types.get(arg));
			if (target?.family === 'char') {
				const input = expr(arg);
				const type = integer(input, arg);
				const cp = coerce(input, 'u32', arg, true);
				const invalid = register(`icmp uge i32 ${cp}, 1114112`);
				const surrogate = register(`icmp ult i32 ${register(`sub i32 ${cp}, 55296`)}, 2048`);
				const replace = register(`or i1 ${invalid}, ${surrogate}`);
				return { type: 'u32', character: true, operand: type === 'u8' ? cp
					: register(`select i1 ${replace}, i32 65533, i32 ${cp}`) };
			}
			if (target?.family === 'data') {
				if (arg.kind === 'data' && !widerLiteral(arg, target)) return record(arg, target);
				const input = expr(arg);
				if (!hasHandle(target)) return normalizeRecord(input, target, node);
				return movedValue(input, shape(target, node), node);
			}
			const conversion = facts?.conversions.get(node) ?? node.conversion;
			if (!conversion) return unsupported(node);
			return convert(node, arg, conversion.target, conversion.range);
		}

		function directCall(node: Nodes['call']): Value | undefined {
			const bound = facts?.calls.get(node);
			if (bound) return emitBound(bound, node);
			const [callee, arg] = node.children;
			if (callee.kind === 'typeident') {
				if (arg) return construct(node, arg);
				const target = facts?.types.get(node);
				if (target && recordFields(target)['__trace']) return errorRecord(target, node);
			}
			const args = arg?.kind === ',' ? arg.children : arg ? [arg] : [];
			const target = callee.kind === 'ident' && functions.get(callee.symbol);
			if (target) return call(target, args.map(expr), node);
			return intrinsic(node, args.map(expr), node.intrinsic) ?? unsupported(node);
		}

		function emitOutput(input: Value, node: Node): void {
			if (input.variants) {
				for (const variant of input.variants) {
					const test = register(`icmp eq i8 ${input.tag}, ${variantTag(variant, node)}`);
					branches(test, () => emitOutput(decodeVariant(input, variant), node), () => {});
				}
				return;
			}
			if (input.type === 'double' && entry?.float64Text) {
				input = emitBound(entry.float64Text, node, input) ?? unsupported(node);
			} else if (input.heap?.family === 'data' && recordFields(input.heap)['__trace']) {
				const formatter = entry?.errorText;
				const target = formatter === undefined ? undefined : prepared?.[formatter];
				if (!target) return unsupported(node);
				input = call(target, [input], node) ?? unsupported(node);
			}
			if (entry?.testMode) {
				const text = asString(input, node);
				runtime.add(printString);
				runtime.add(testOutput);
				runtime.add('declare i32 @putchar(i32)');
				runtime.add('declare i32 @fflush(ptr)');
				instruction(`call void @gb.test.output(ptr ${text.operand}, i32 ${length(text)})`);
			} else print(input, node);
		}

		function print(input: Value, node: Node): void {
			const { type, operand } = input;
			if (input.tag !== undefined || isVector(type) || type === 'i128') return unsupported(node);
			if (target === 'wasm32') runtime.add(wasmOutput);
			else {
				runtime.add('declare i64 @write(i32, ptr, i64)');
				runtime.add(nativeWrite);
				runtime.add('declare void @llvm.memcpy.p0.p0.i64(ptr, ptr, i64, i1)');
				runtime.add(nativeOutput);
			}

			function write(data: string, size: string | number): void {
				instruction(`call void @out_buffer(ptr ${data}, i32 ${size})`);
			}

			if (input.character) {
				const output = storage('[4 x i8]');
				encodeCharacter(operand, output, bytes => write(output, bytes));
			} else if (type === 'i1' || type === 'ptr') {
				const text = asString(input, node);
				write(payload(text.operand), length(text));
			} else if (isFloat(type)) {
				const output = storage('[32 x i8]');
				write(output, formatFloat(input, output, node));
			} else {
				const bits = coerce(input, 'i64', node);
				runtime.add(integerOutput);
				instruction(`call void @gb.out.integer(i64 ${bits}, i1 ${!isUnsigned(type)})`);
			}
		}

		function integerFormat(type: Representation): string {
			const format = `%${irType(type) === 'i64' ? 'll' : ''}${isUnsigned(type) ? 'u' : 'd'}`;
			const name = `@.format.${type}`;
			runtime.add(`${name} = private unnamed_addr constant [${format.length + 1} x i8] c"${format}\\00"`);
			return name;
		}

		function matchesVariant(type: CheckedAstType | undefined, variant: Variant): boolean {
			if (type?.family === 'union' && Array.isArray(type.members))
				return type.members.some((member: CheckedAstType) => matchesVariant(member, variant));
			const expected = plainVariant(type);
			return (expected !== undefined && variantKey(expected) === variantKey(variant)) ||
				(type?.name === 'Error' && !!recordFields(variant.heap)['__trace']);
		}

		function dispatchInput(input: Value, variant: Variant, type: CheckedAstType | undefined): Value {
			const target = type?.family === 'union' && abiShape(type);
			if (!target || !target.variants) return decodeVariant(input, variant);
			const operand = resizePayload(input.operand, irType(input.type), irType(target.type));
			const exact = target.variants.some(member => variantKey(member) === variantKey(variant));
			const accepted = !exact && target.variants.find(member => matchesVariant(member.heap, variant));
			const tag = accepted ? String(variantTag(accepted, root)) : input.tag;
			return { ...target, operand, tag, slots: input.slots, view: input.view, data: input.data, extent: input.extent };
		}

		function stringMatch(type: CheckedAstType | undefined, value: Value): string | undefined {
			if (variantKey(value) !== 'string') return;
			const members: readonly CheckedAstType[] = type?.family === 'union' && Array.isArray(type.members)
				? type.members : type ? [type] : [];
			let match: string | undefined;
			for (const member of members) {
				if (member.family === 'string') return;
				if (member.family !== 'literal' || typeof member.value !== 'string') continue;
				const expected = constantString(member.value);
				const test = register(`icmp eq ptr ${value.operand}, ${expected.operand}`);
				match = match ? register(`or i1 ${match}, ${test}`) : test;
			}
			return match;
		}

		function dispatchValue(arms: readonly Node[], input: Value, variant: Variant, node: Node): Value {
			const [arm, ...rest] = arms;
			if (arm?.kind !== 'fn') return unsupported(node);
			const type = armType(arm);
			const emit = () => stageBlock(arm, dispatchInput(input, variant, type)) ?? unsupported(arm);
			if (rest.length && variantKey(variant) === 'string') {
				const test = stringMatch(type, decodeVariant(input, variant));
				if (test) return branch(test, emit, () => dispatchValue(rest, input, variant, node), node);
			}
			return emit();
		}

		function dispatch(node: Nodes['|'], input: Value): Value {
			const stages = astDispatchArms<Context>(node);
			if (!stages || !input.variants) return unsupported(node);
			function choose(variants: readonly Variant[]): Value {
				const [variant, ...rest] = variants;
				if (!variant || !stages) return unsupported(node);
				const arms = stages.filter(candidate => matchesVariant(armType(candidate), variant));
				const run = () => dispatchValue(arms, input, variant, node);
				return rest.length ? branch(register(`icmp eq i8 ${input.tag}, ${variantTag(variant, node)}`),
					run, () => choose(rest), node) : run();
			}
			return choose(input.variants);
		}

		function stageBlock(
			stage: Nodes['fn'],
			carrier: Value | undefined,
			yieldValue?: (input: Value) => void,
		): Value | undefined {
			const outer = { locals, dollar, completion };
			locals = new Map(locals);
			dollar = carrier;
			const parameters = stage.parameters ?? [];
			const order = parameters.length > 1
				? inlinePipeOrder(Object.keys(recordFields(carrier?.heap)), parameters.map(p => p.symbol.name))
				: undefined;
			if (carrier) parameters.forEach((parameter, index) => {
				const symbol = parameter.symbol;
				const value = parameters.length === 1 ? carrier : recordMember(carrier, order?.[index] ?? index, parameter);
				locals.set(symbol, value);
			});
			try {
				const body = stage.statements ?? [];
				if (yieldValue) {
					scoped(() => streamBody(body, input => {
						const inner = { locals, dollar, completion };
						({ locals, dollar, completion } = outer);
						try {
							yieldValue(input);
						} finally {
							({ locals, dollar, completion } = inner);
						}
					}));
					return;
				}
				const statements = body.filter(node => node.kind !== 'comment');
				const tail = statements.pop();
				const result = scoped(() => {
					for (const statement of statements) emitStatement(statement);
					if (!tail) return;
					const input = evaluate(tail.kind === 'next' ? tail.children?.[0] ?? tail : tail);
					if (input) retain(input);
					return input;
				});
				if (result) return track(result);
			} finally {
				({ locals, dollar, completion } = outer);
			}
		}

		function armType(arm: Node): CheckedAstType | undefined {
			if (arm.kind !== 'fn' || arm.parameters?.length !== 1) return;
			const symbol = arm.parameters[0]?.symbol;
			if (symbol) return facts?.types.get(symbol) ?? symbol.type;
		}

		function literalTest(input: Value, literal: number | boolean): string {
			const ir = irType(input.type);
			const compare = isFloat(input.type) ? 'fcmp oeq' : 'icmp eq';
			const constant = isFloat(input.type) ? floatConstant(Number(literal))
				: ir === 'i1' ? String(Boolean(literal)) : String(Number(literal));
			return register(`${compare} ${ir} ${input.operand}, ${constant}`);
		}

		function dispatchStream(
			arms: readonly Node[],
			rest: readonly Node[],
			input: Value,
			yieldValue: (input: Value) => void,
		): void {
			for (const arm of arms) {
				if (arm.kind !== 'fn') return unsupported(arm);
				const type = armType(arm);
				const run = (carrier?: Value) => {
					stageBlock(arm, carrier, value => { drive(rest, value, yieldValue); });
				};
				if (type?.family === 'literal' && typeof type.value !== 'string') {
					const literal = type.value;
					if (typeof literal !== 'number' && typeof literal !== 'boolean') return unsupported(arm);
					if (input.type !== 'ptr') branches(literalTest(input, literal), () => run(input), () => {});
				} else if (input.tag === undefined) {
					if (!matchesVariant(type, input)) continue;
					const test = stringMatch(type, input);
					if (test) branches(test, () => run(input), () => {});
					else run(input);
				} else tagArm(input, input.tag, type, run);
			}
		}

		function tagArm(input: Value, tag: string, type: CheckedAstType | undefined, run: (carrier?: Value) => void): void {
			for (const variant of input.variants ?? []) {
				if (!matchesVariant(type, variant)) continue;
				const test = register(`icmp eq i8 ${tag}, ${variantTag(variant, root)}`);
				branches(test, () => {
					const emit = () => run(dispatchInput(input, variant, type));
					const match = variantKey(variant) === 'string' && stringMatch(type, decodeVariant(input, variant));
					if (match) branches(match, emit, () => {});
					else emit();
				}, () => {});
			}
		}

		function drive(
			stages: readonly Node[],
			carrier: Value,
			yieldValue?: (input: Value) => void,
			index = 0,
		): Value | undefined {
			const stage = stages[index];
			const nextIndex = index + 1;
			if (!stage) {
				if (yieldValue) yieldValue(carrier);
				else return carrier;
				return;
			}
			if (yieldValue && stage.kind === '|') {
				const arms = astDispatchArms<Context>(stage);
				if (!arms) return unsupported(stage);
				dispatchStream(arms, stages.slice(nextIndex), carrier, yieldValue);
				return;
			}
			const type = armType(stage);
			if (yieldValue && type && (carrier.tag !== undefined || type.family === 'literal')) {
				let end = nextIndex;
				while (end < stages.length && armType(stages[end] ?? stage)) end++;
				dispatchStream(stages.slice(index, end), stages.slice(end), carrier, yieldValue);
				return;
			}
			if (carrier.variants && carrier.tag !== undefined) {
				if (!yieldValue) {
					if (stage.kind !== '|') return unsupported(stage);
					return drive(stages, dispatch(stage, carrier), undefined, nextIndex);
				}
				for (const type of carrier.variants) {
					const test = register(`icmp eq i8 ${carrier.tag}, ${variantTag(type, stage)}`);
					branches(test, () => { drive(stages, decodeVariant(carrier, type), yieldValue, index); }, () => {});
				}
				return;
			}

			const next = yieldValue ? (input: Value) => { drive(stages, input, yieldValue, nextIndex); } : undefined;
			const result = driveStage(stage, carrier, next);
			if (result) return drive(stages, result, yieldValue, nextIndex);
		}

		function driveStage(stage: Node, carrier: Value, yieldValue?: (input: Value) => void): Value | undefined {
			const alternatives = facts?.stages.get(stage);
			if (alternatives) {
				const bound = alternatives.find(alternative => {
					const variant = plainVariant(alternative.input);
					return variant && variantKey(variant) === variantKey(carrier);
				})
					?? (alternatives.length === 1 ? alternatives[0] : undefined);
				if (!bound) return unsupported(stage);
				return emitBound(bound, stage, carrier, yieldValue);
			}
			switch (stage.kind) {
				case 'ident': {
					if (stage.standardOutput || stage.symbol === standardOutput) {
						emitOutput(carrier, stage);
						return;
					}
					const target = functions.get(stage.symbol);
					if (target) return call(target, [carrier], stage);
					break;
				}
				case '|':
					if (carrier.tag !== undefined) return dispatch(stage, carrier);
					break;
				case 'fn':
					if (carrier.tag === undefined) return stageBlock(stage, carrier, yieldValue);
					break;
				default:
					break;
			}
			return unsupported(stage);
		}

		function pipe(node: Nodes['>>'], yieldValue?: (input: Value) => void): Value | undefined {
			const [input, ...stages] = node.children;
			if (!input || !stages.length) return unsupported(node);
			const [first, ...rest] = stages;
			const packed = first && facts?.stages.get(first)?.find(alternative => alternative.packed);
			if (first && packed) {
				const result = emitBound(packed, first, undefined, yieldValue
					? carrier => { drive(rest, carrier, yieldValue); } : undefined);
				if (result) return drive(rest, result, yieldValue);
				return;
			}
			if (yieldValue) {
				if (input.kind === 'loop') loop(stages, yieldValue);
				else emitValues(input, carrier => { drive(stages, carrier, yieldValue); });
			}
			else {
				const value = expr(input);
				if (!value.variants) return drive(stages, value);
				const type = carrier(shape(facts?.types.get(node), node));
				const abi = abiType(type);
				const slot = storage(abi);
				const owned = hasHeap(type) ? referenceSlot() : undefined;
				instruction(`store ${abi} zeroinitializer, ptr ${slot}`);
				drive(stages, value, input => {
					const packed = pack(input, type, node);
					if (owned) replaceReference(owned, unpack(type, packed));
					instruction(`store ${abi} ${packed}, ptr ${slot}`);
				});
				return unpack(type, register(`load ${abi}, ptr ${slot}`), owned);
			}
		}

		function jump(target: string): void {
			instruction(`br label %${target}`);
		}

		function exit(target: Exit | undefined, node: Node): void {
			if (!target) return unsupported(node);
			cleanup(target.scope);
			jump(target.label);
			label(`dead${nextBlock++}`);
		}

		function loop(stages: readonly Node[], yieldValue: (input: Value) => void): void {
			const id = nextBlock++;
			const head = `loop${id}`, increment = `increment${id}`, end = `end${id}`;
			const entry = block;
			const previous = breakLabel;
			jump(head);
			label(head);
			const index = value('i32', `phi i32 [ 0, %${entry} ], [ %index${id}, %${increment} ]`);
			breakLabel = { label: end, scope };
			scoped(() => { drive(stages, index, yieldValue); });
			breakLabel = previous;
			jump(increment);
			label(increment);
			instruction(`%index${id} = add i32 ${index.operand}, 1`);
			jump(head);
			label(end);
		}

		function finishCompletion(): void {
			const end = completion?.label;
			if (end) {
				jump(end);
				label(end);
			}
		}

		function streamBody(statements: readonly Node[], yieldValue: (input: Value) => void): void {
			const previous = completion;
			completion = { scope };
			try {
				for (const statement of statements) {
					if (statement.kind === 'def') emitStatement(statement);
					else statementScope(statement, () => emitValues(statement, yieldValue));
					if (statement.kind === 'done') break;
				}
				finishCompletion();
			} finally {
				completion = previous;
			}
		}

		function emitStream(
			target: Function<Context>,
			args: readonly Value[],
			yieldValue: (input: Value) => void,
			node: Node,
		): void {
			if (activeStreams.has(target)) {
				if (target.stream !== 'many') return unsupported(node);
				streamEffects.add(target);
				call(target, args, node);
				return;
			}
			const caller = { locals, facts, dollar, completion, frame };
			const concrete: Value[] = [];
			for (const [index, [, shape]] of target.parameters.entries()) {
				if (!shape) continue;
				const arg = args[index];
				if (!arg) return unsupported(node);
				concrete[index] = target.ownedParameters?.[index] && hasResource(shape)
					? movedValue(arg, shape, node)
					: unpack(shape, pack(arg, shape, node));
			}
			activeStreams.add(target);
			try {
				inScope(target, concrete, () => streamBody(target.body, input => {
					const callee = { locals, facts, dollar, completion, frame };
					({ locals, facts, dollar, completion, frame } = caller);
					activeStreams.delete(target);
					try {
						yieldValue(input);
					} finally {
						activeStreams.add(target);
						({ locals, facts, dollar, completion, frame } = callee);
					}
				}));
			} finally {
				activeStreams.delete(target);
			}
		}

		function discardInitializer(node: Node): void {
			if (node.kind === 'fn' || node.kind === 'ident') return;
			if (node.kind === 'propdef' && node.value) return discardInitializer(node.value);
			if (node.kind === 'data') return node.children.forEach(discardInitializer);
			const projection = facts?.projections?.get(node);
			if (!projection) return emitValues(node);
			if (!projection.initializers) return discardInitializer(projection.selected);
			projection.initializers.forEach(discardInitializer);
		}

		function emitValues(node: Node, sink?: (input: Value) => void): void {
			const emit = sink ? (child: Node) => emitValues(child, sink) : discardInitializer;
			const yieldValue = sink ?? (() => {});
			switch (node.kind) {
				case 'fn':
					streamBody(node.statements ?? [], yieldValue);
					return;
				case ',':
					for (const child of node.children) emit(child);
					return;
				case '(':
					emit(node.children[0]);
					return;
				case 'next':
					if (node.children?.[0]) emit(node.children[0]);
					return;
				case '?': {
					const [condition, yes, no] = node.children;
					branches(operand(expr(condition), 'i1', condition), () => emit(yes), () => {
						if (no) emit(no);
					});
					return;
				}
				case '>>':
					pipe(node, yieldValue);
					return;
				case 'def':
					emitStatement(node);
					return;
				case 'call': {
					const bound = facts?.calls.get(node);
					const input = bound ? emitBound(bound, node, undefined, yieldValue) : directCall(node);
					if (input) yieldValue(input);
					return;
				}
				case '->': {
					const input = thread(node, yieldValue);
					if (input) yieldValue(input);
					return;
				}
				case '??': {
					const [left, right] = node.children;
					const optional = optionalValue(left);
					if (!optional) return emit(right);
					const { present, read } = optional;
					branches(present, () => yieldValue(read()), () => emit(right));
					return;
				}
				case 'break': return exit(breakLabel, node);
				case 'done':
					if (!completion) return unsupported(node);
					return exit({ label: completion.label ??= `done${nextBlock++}`, scope: completion.scope }, node);
				case 'comment': return;
				default: {
					const input = evaluate(node);
					if (input) yieldValue(input);
				}
			}
		}

		function thread(node: Nodes['->'], yieldValue?: (input: Value) => void): Value | undefined {
			const plan = facts?.threads.get(node);
			if (!plan) return unsupported(node);
			for (const operation of plan.operations) {
				if (operation.kind === 'bind') {
					if (operation.reference.kind !== 'ident') return unsupported(operation.reference);
					locals.set(operation.reference.symbol, expr(operation.expression));
				} else evaluate(operation.call);
			}
			if (yieldValue) emitValues(plan.result, yieldValue);
			else return evaluate(plan.result);
		}

		function optionalValue(left: Node) {
			if (left.kind !== 'call') return unsupported(left);
			const bound = facts?.calls.get(left);
			const target = bound?.target === undefined ? undefined : prepared?.[bound.target];
			if (bound && target?.result === 'void' && !target.stream) {
				emitBound(bound, left);
				return;
			}
			if (!bound || target?.stream !== 'optional' || target.result === 'void') return unsupported(left);
			const type = target.result;
			const abi = abiType(type);
			const slot = storage(abi);
			const owned = hasHeap(type) ? referenceSlot() : undefined;
			const present = storage('i1');
			instruction(`store i1 false, ptr ${present}`);
			emitBound(bound, left, undefined, input => {
				const packed = pack(input, type, left);
				if (owned) replaceReference(owned, unpack(type, packed));
				instruction(`store ${abi} ${packed}, ptr ${slot}`);
				instruction(`store i1 true, ptr ${present}`);
			});
			return { present: register(`load i1, ptr ${present}`), read: () => unpack(type, register(`load ${abi}, ptr ${slot}`), owned) };
		}

		function evaluate(node: Node): Value | undefined {
			switch (node.kind) {
				case 'call': return directCall(node);
				case '>>': return pipe(node);
				case '->': return thread(node);
				case 'ident':
					return node.symbol.type?.family === 'void' ? undefined : expr(node);
				default: return expr(node);
			}
		}

		function expr(node: Node): Value {
			switch (node.kind) {
				case 'number':
					return numberLiteral(node);
				case 'string': case 'interp':
					return stringLiteral(node);
				case 'data':
					return record(node);
				case '.':
					return member(node);
				case 'ident': {
					const local = locals.get(node.symbol);
					if (local) return local;
					const global = globals.get(node.symbol);
					if (global) return loadMember(global.type, global.name);
					if (node.symbol.kind === 'literal' && typeof node.symbol.value === 'string')
						return constantString(node.symbol.value);
					if (node.symbol.kind === 'literal' && typeof node.symbol.value === 'boolean')
						return { type: 'i1', operand: String(node.symbol.value) };
					if (node.symbol.kind === 'literal' && typeof node.symbol.value === 'number' &&
						isFloat(scalar(node.symbol.type) ?? 'i1'))
						return { type: 'double', operand: floatConstant(node.symbol.value) };
					return unsupported(node);
				}
				case '$':
					return dollar ?? unsupported(node);
				case '(':
					return expr(node.children[0]);
				case '~':
					return complement(node);
				case 'negate': {
					const [child] = node.children;
					const input = expr(child);
					if (isFloat(input.type) && input.tag === undefined)
						return value(input.type, `fneg ${input.type} ${input.operand}`);
					const type = irType(integer(input, child));
					return value(type, `sub ${type} 0, ${input.operand}`);
				}
				case '!': {
					const [child] = node.children;
					return value('i1', `xor i1 ${operand(expr(child), 'i1', child)}, true`);
				}
				case '+': case '-': case '*': case '/': case '%':
					return arithmeticValue(node);
				case '&': case '|': case '^': case '<:': case ':>':
					return bitwiseValue(node);
				case '==': case '!=': case '<': case '>': case '<=': case '>=':
					return compare(node);
				case '&&':
				case '||': {
					const [left, right] = node.children;
					const test = operand(expr(left), 'i1', left);
					const evaluate = (): Value => ({ type: 'i1', operand: operand(expr(right), 'i1', right) });
					const onTrue = (): Value => ({ type: 'i1', operand: 'true' });
					const onFalse = (): Value => ({ type: 'i1', operand: 'false' });
					return node.kind === '&&'
						? branch(test, evaluate, onFalse, node)
						: branch(test, onTrue, evaluate, node);
				}
				case '?': {
					const [condition, yes, no] = node.children;
					if (!no) return unsupported(node);
					return branch(operand(expr(condition), 'i1', condition), () => expr(yes), () => expr(no), node);
				}
				case 'call':
					return directCall(node) ?? unsupported(node);
				case '>>':
					return pipe(node) ?? unsupported(node);
				case '->':
					return thread(node) ?? unsupported(node);
				case '??': {
					const [left, right] = node.children;
					const optional = optionalValue(left);
					return optional ? branch(optional.present, optional.read, () => expr(right), node) : expr(right);
				}
				default:
					return unsupported(node);
			}
		}

		function storeGlobal(symbol: CheckedSymbol, input: Value, node: Node): void {
			const global = globals.get(symbol) ?? unsupported(node);
			const old = hasHeap(global.type) ? heapPointer(loadMember(global.type, global.name)) : undefined;
			storeMember(input, global.type, global.name, node);
			if (old !== undefined) instruction(`call void @gb.release(ptr ${old})`);
		}

		function emitStatement(node: Node): void {
			switch (node.kind) {
				case 'def': {
					if (!facts && node.symbol.flags & Flags.Variable) return unsupported(node);
					const target = shape(facts?.types.get(node.symbol) ?? node.symbol.type, node);
					const owner = scope;
					statementScope(node, () => {
						const result = expr(node.value);
						const binding = result.view ? carrier(target) : target;
						const input = unpack(binding, pack(result, binding, node, 'retain'));
						locals.set(node.symbol, track(input, owner, node.symbol));
					});
					return;
				}
				case '=': {
					const [target, source] = node.children;
					if (target.kind !== 'ident') return unsupported(target);
					statementScope(node, () => storeGlobal(target.symbol, expr(source), node));
					return;
				}
				case 'call': case '>>': case '->': case ',': case '?':
					statementScope(node, () => emitValues(node, () => {
						if (!phase) unsupported(node);
					}));
					return;
				default:
					if (phase && facts) {
						statementScope(node, () => { evaluate(node); });
						return;
					}
					return unsupported(node);
			}
		}

		function safeTailCall(target: Function<Context>, result: Shape, bound: CheckedCall<Node>): boolean {
			if (target.stream || target.result === 'void') return false;
			if (target !== fn && (variantKey(target.result) !== variantKey(result) ||
				target.result.variants?.map(variantKey).join() !== result.variants?.map(variantKey).join())) return false;
			return target.parameters.every(([, type], index) => !type || !hasHeap(type) ||
				(!!target.ownedParameters?.[index] && (target === fn || bound.arguments[index]?.kind === 'ident')));
		}

		function tailPipelineBinding(source: Node | undefined, stage: Node | undefined): CheckedCall<Node> | undefined {
			if (!source || stage?.kind !== 'ident' || abiShape(facts?.types.get(source))?.variants) return;
			const alternatives = facts?.stages.get(stage);
			if (alternatives?.length !== 1) return;
			const bound = alternatives[0];
			if (bound && !bound.packed && !bound.spread) return bound;
		}

		function tailCall(node: Node, result: Shape): boolean {
			const pipe = node.kind === '>>' && node.children.length === 2 ? node.children : undefined;
			const bound = node.kind === 'call' ? facts?.calls.get(node) : tailPipelineBinding(pipe?.[0], pipe?.[1]);
			const target = bound?.target === undefined ? undefined : prepared?.[bound.target];
			if (!bound || !target || !safeTailCall(target, result, bound)) return false;
			if (target !== fn && node.kind === 'call' && node.children[0].kind !== 'ident') return false;
			const source = pipe?.[0];
			const args = argumentsFor(bound, target, node, source ? expr(source) : undefined);
			call(target, args, node, true);
			return true;
		}

		function emitReturn(node: Node, result: Shape): void {
			if (node.kind === '?' && node.children[2]) {
				const [condition, yes, no] = node.children;
				const id = nextBlock++;
				const truthy = `return.true${id}`, falsy = `return.false${id}`;
				const test = operand(expr(condition), 'i1', condition);
				instruction(`br i1 ${test}, label %${truthy}, label %${falsy}`);
				label(truthy);
				emitReturn(yes, result);
				label(falsy);
				emitReturn(no, result);
			} else {
				if (tailCall(node, result)) return;
				const returned = pack(expr(node), result, node, 'retain');
				cleanup();
				instruction(`ret ${abiType(result)} ${returned}`);
			}
		}

		function emitPhase(phase: EntryPhase, plan: NonNullable<typeof entry>): void {
			if (phase === 'dispose') {
				for (const { name, type } of globals.values()) {
					if (!hasHeap(type)) continue;
					runtime.add(referenceRuntime);
					const pointer = heapPointer(loadMember(type, name));
					instruction(`call void @gb.release(ptr ${pointer})`);
					instruction(`store ${memoryType(type)} zeroinitializer, ptr ${name}${memberAlignment(type)}`);
				}
				instruction('ret void');
			} else {
				for (const { definition, initial, once } of plan.globals) {
					if (initial !== (phase === 'initial')) continue;
					const init = () => statementScope(definition, () => storeGlobal(definition.symbol, expr(definition.value), definition));
					if (once && target === 'wasm32') {
						const global = globals.get(definition.symbol) ?? unsupported(definition);
						const prior = register(`load ptr, ptr ${global.name}`);
						branches(register(`icmp eq ptr ${prior}, null`), init, () => {});
					} else init();
				}
				if (phase !== 'initial') for (const statements of plan.statements) {
					scoped(() => {
						for (const statement of statements)
							if (statement.kind !== 'comment') emitStatement(statement);
					});
				}
				instruction(isMain ? 'ret i32 0' : 'ret void');
			}
		}

		function emitFunctionBody(): void {
			const body = fn.body.filter(node => node.kind !== 'comment');
			if (fn.stream) {
				activeStreams.add(fn);
				streamBody(body, () => {});
				cleanup();
				instruction('ret void');
			} else if (isMain || fn.result === 'void') {
				completion = isMain ? undefined : { scope };
				for (const statement of body) {
					if (statement.kind === 'next' || statement.kind === 'done')
						statementScope(statement, () => emitValues(statement, () => {}));
					else emitStatement(statement);
					if (statement.kind === 'done') break;
				}
				finishCompletion();
				cleanup();
				instruction(isMain ? 'ret i32 0' : 'ret void');
			} else {
				const tail = body.findIndex(node => node.kind === 'next');
				const end = tail < 0 ? body.length - 1 : tail;
				for (const statement of body.slice(0, end)) emitStatement(statement);
				const statement = body[end];
				const result = statement?.kind === 'next' ? statement.children?.[0] : statement;
				if (!result) return unsupported(statement ?? root);
				emitReturn(result, fn.result);
			}
		}

		if (phase && entry) emitPhase(phase, entry);
		else emitFunctionBody();
		if (isMain && runtime.has(nativeArguments)) {
			lines[0] = 'define i32 @main(i32 %argc, ptr %argv) {';
			allocations.unshift('  %nonempty = icmp sgt i32 %argc, 0', '  %tail = sub i32 %argc, 1',
				'  %count = select i1 %nonempty, i32 %tail, i32 0',
				'  store i32 %count, ptr @gb.argc', '  store ptr %argv, ptr @gb.argv');
		}
		lines.splice(2, 0, ...allocations);
		lines.push('}');
		return lines.join('\n');
	}

	function hostWrapper({ name, target, node }: NonNullable<NonNullable<typeof entry>['exports']>[number]): string {
		const fn = prepared?.[target] ?? unsupported(node);
		if (fn.stream || fn.input || fn.parameters.some(([, type]) => !type || hasHeap(type) || type.variants) ||
			(fn.result !== 'void' && (hasHeap(fn.result) || fn.result.variants)))
			throw new CompilerError(`"${name}" cannot be exposed through the native host ABI`, node);
		if ([...runtime].some(part => part.split('\n').some(line => line.startsWith('declare ') && line.includes(` @${name}(`))))
			throw new CompilerError(`"${name}" conflicts with a native runtime symbol`, node);
		const symbol = Array.from((encoder ??= new TextEncoder()).encode(name), byte =>
			byte === 34 || byte === 92 || byte < 32 || byte > 126
				? `\\${byte.toString(16).padStart(2, '0')}` : String.fromCharCode(byte)).join('');
		const parameters = fn.parameters.map(([, type], index) => `${abiType(type ?? unsupported(node))} %arg${index}`).join(', ');
		const result = fn.result === 'void' ? 'void' : abiType(fn.result);
		const call = `call ${result} @${fn.name}(${parameters})`;
		return `define ${result} @"${symbol}"(${parameters}) {
  ${result === 'void'
			? `${call}
  ret void` : `%result = ${call}
  ret ${result} %result`}
}`;
	}

	function emitEntries(bodies: string[], main: Nodes['main'] | undefined): void {
		function emitEntry(name: string, phase: EntryPhase, body: readonly Node[] = []): void {
			bodies.push(emitBody({ name, result: phase === 'main' ? { type: 'i32' } : 'void',
				parameters: [], body, facts: root.checked?.main }, phase));
		}
		const constructors: string[] = [];
		if (entry?.globals.some(global => global.initial)) {
			emitEntry('gb.initial', 'initial');
			constructors.push('{ i32, ptr, ptr } { i32 65534, ptr @gb.initial, ptr null }');
		}
		if (entry?.exports) {
			emitEntry('gb.library', 'library');
			constructors.push('{ i32, ptr, ptr } { i32 65535, ptr @gb.library, ptr null }');
		} else emitEntry('main', 'main', main?.statements);
		if (constructors.length) runtime.add(
			`@llvm.global_ctors = appending global [${constructors.length} x { i32, ptr, ptr }] [${constructors.join(', ')}]`);
		if (target === 'native' && [...globals.values()].some(global => hasHeap(global.type))) {
			emitEntry('gb.dispose', 'dispose');
			runtime.add('@llvm.global_dtors = appending global [1 x { i32, ptr, ptr }] [{ i32, ptr, ptr } { i32 65535, ptr @gb.dispose, ptr null }]');
		}
	}

	const { definitions, main } = legacyDefinitions();
	const bodies = [...definitions, ...(prepared ?? [])].filter(fn => !fn.stream).map(fn => emitBody(fn));
	emitEntries(bodies, main);
	for (const fn of streamEffects) bodies.push(emitBody(fn));
	if (entry?.exports) bodies.push(...entry.exports.map(hostWrapper));
	const layout = target === 'wasm32'
		? ['target datalayout = "e-m:e-p:32:32-p10:8:8-p20:8:8-i64:64-n32:64-S128-ni:1:10:20"']
		: [];
	return [...layout, ...runtimeDefinitions(runtime, referenceRuntime), ...bodies, ''].join('\n');
}

function runtimeDefinitions(runtime: Set<string>, referenceRuntime: string): string[] {
	if (runtime.has(nativeOutput)) runtime.delete(emptyFlush);
	else if (runtime.has(allocator)) runtime.add(emptyFlush);
	if (runtime.has(nativeHandle)) runtime.add(handleRuntime(runtime.has(nativeUnixCleanup), runtime.has(nativeSignals) || runtime.has(darwinSignals)));
	const heapPrelude = runtime.delete(referenceRuntime) ? [referenceRuntime] : [];
	return [...heapPrelude, ...runtime];
}

function resourcePlatform(target: string, nativeOS?: string, nativeArch?: string) {
	const darwin = target === 'native' && nativeOS === 'darwin' && nativeArch === 'arm64';
	const errno = darwin ? '__error' : '__errno_location';
	const enabledResource = (name: ResourceHost) => target === 'native' && (nativeOS === 'linux' || darwin && darwinResources.has(name));
	return {
		darwin, errno, enabledResource, errnoDeclaration: `declare ptr @${errno}()`,
		closeOnExec: darwin ? 0x1000000 : 0o2000000,
		pipeRuntime: darwin ? darwinPipe : 'declare i32 @pipe2(ptr, i32)',
		nonblockingRuntime: nativeNonblocking(darwin ? 4 : nonblocking),
	};
}

const darwinResources = new Set<ResourceHost>([
	'spawnHost', 'takeStreamHost', 'watchHost', 'signalsHost', 'signalHost', 'waitHost', 'readSignalHost',
	'checkHost', 'closeHost', 'nonblockingHost', 'readIntoHost', 'writeFromHost', 'pollHost', 'updateInterestHost',
]);

const nativeHandle = 'declare i32 @close(i32)';

function handleRuntime(unix: boolean, signals: boolean) {
	return `define internal i32 @gb.close(ptr %object) {
entry:
  %slot = getelementptr %gb.heap, ptr %object, i32 1
  %fd = load i32, ptr %slot
  %closed = icmp eq i32 %fd, -1
  br i1 %closed, label %stale, label %close
stale:
  ret i32 -2
close:
  store i32 -1, ptr %slot
  %rc = call i32 @close(i32 %fd)
${unix ? `  %cleanup = call i32 @gb.unix.cleanup(ptr %object, ptr %slot)
  %status = or i32 %rc, %cleanup` : ''}
${signals ? `  %restore = call i32 @gb.signals.release(ptr %object)
  %combined = or i32 ${unix ? '%status' : '%rc'}, %restore` : ''}
  %ok = icmp eq i32 ${signals ? '%combined' : unix ? '%status' : '%rc'}, 0
  %result = select i1 %ok, i32 0, i32 -3
  ret i32 %result
}
define internal void @gb.drop.handle(ptr %object) {
  call i32 @gb.close(ptr %object)
  ret void
}`;
}

const linuxPoll = { POLLIN: 1, POLLOUT: 4, POLLERR: 8, POLLHUP: 16, POLLNVAL: 32 };
const pollRequestMask = linuxPoll.POLLIN | linuxPoll.POLLOUT;
const pollEntryLayout = '{ { i64, i8 }, i32, i32 }';
const nativePoll = (errno: string, darwin: boolean) => `%gb.pollfd = type { i32, i16, i16 }
%gb.pollentry = type ${pollEntryLayout}
declare i32 @poll(ptr, ${darwin ? 'i32' : 'i64'}, i32)
define internal i32 @gb.poll(ptr %entries, i32 %length, i32 %timeout) {
entry:
  %n = zext i32 %length to i64
  %bytes = mul i64 %n, 8
  %large = icmp ugt i64 %bytes, 2147483647
  %negative = icmp slt i32 %timeout, 0
  %invalid = or i1 %large, %negative
  %empty = icmp eq i32 %length, 0
  %skip = or i1 %invalid, %empty
  %initial = select i1 %invalid, i32 -4, i32 0
  br i1 %skip, label %scan, label %allocate
allocate:
  %storage = call ptr @malloc(i64 %bytes)
  %oom = icmp eq ptr %storage, null
  %allocation = select i1 %oom, i32 -7, i32 0
  br label %scan
scan:
  %fds = phi ptr [null, %entry], [%storage, %allocate]
  %status = phi i32 [%initial, %entry], [%allocation, %allocate]
  br label %loop
loop:
  %index = phi i64 [0, %scan], [%next, %advance]
  %count = phi i64 [0, %scan], [%used, %advance]
  %error = phi i32 [%status, %scan], [%result, %advance]
  %done = icmp eq i64 %index, %n
  br i1 %done, label %checked, label %load
load:
  %slot = getelementptr ptr, ptr %entries, i64 %index
  %row = load ptr, ptr %slot
  %unset = icmp eq ptr %row, null
  br i1 %unset, label %advance, label %clear
clear:
  %data = getelementptr %gb.heap, ptr %row, i32 1
  %ready = getelementptr %gb.pollentry, ptr %data, i32 0, i32 2
  store i32 0, ptr %ready
  %ok = icmp eq i32 %error, 0
  br i1 %ok, label %validate, label %advance
validate:
  %handle = load ptr, ptr %data
  %cell = getelementptr %gb.heap, ptr %handle, i32 1
  %fd = load i32, ptr %cell
  %closed = icmp eq i32 %fd, -1
  %events = getelementptr %gb.pollentry, ptr %data, i32 0, i32 1
  %mask = load i32, ptr %events
  %bits = and i32 %mask, ${pollRequestMask}
  %unknown = icmp ne i32 %bits, %mask
  %none = icmp eq i32 %mask, 0
  %bad = or i1 %unknown, %none
  %range = select i1 %bad, i32 -4, i32 0
  %code = select i1 %closed, i32 -2, i32 %range
  %item = getelementptr %gb.pollfd, ptr %fds, i64 %count
  store i32 %fd, ptr %item
  %interest = getelementptr %gb.pollfd, ptr %item, i32 0, i32 1
  %short = trunc i32 %mask to i16
  store i16 %short, ptr %interest
  %added = add i64 %count, 1
  br label %advance
advance:
  %used = phi i64 [%count, %load], [%count, %clear], [%added, %validate]
  %result = phi i32 [%error, %load], [%error, %clear], [%code, %validate]
  %next = add i64 %index, 1
  br label %loop
checked:
  %valid = icmp eq i32 %error, 0
  br i1 %valid, label %wait, label %finish
wait:
${darwin ? '  %nfds = trunc i64 %count to i32' : ''}
  %rc = call i32 @poll(ptr %fds, ${darwin ? 'i32 %nfds' : 'i64 %count'}, i32 %timeout)
  %failed = icmp slt i32 %rc, 0
  br i1 %failed, label %failure, label %success
success:
  %timeoutReached = icmp eq i32 %rc, 0
  br i1 %timeoutReached, label %finish, label %publish
failure:
  %location = call ptr @${errno}()
  %errno = load i32, ptr %location
  %interrupted = icmp eq i32 %errno, 4
  %failureCode = select i1 %interrupted, i32 -6, i32 -3
  br label %finish
publish:
  %i = phi i64 [0, %success], [%inc, %step]
  %j = phi i64 [0, %success], [%taken, %step]
  %end = icmp eq i64 %j, %count
  br i1 %end, label %finish, label %lookup
lookup:
  %address = getelementptr ptr, ptr %entries, i64 %i
  %object = load ptr, ptr %address
  %missing = icmp eq ptr %object, null
  br i1 %missing, label %step, label %update
update:
  %revents = getelementptr %gb.pollfd, ptr %fds, i64 %j, i32 2
  %flags = load i16, ptr %revents
  %wide = zext i16 %flags to i32
  %nval = and i32 %wide, ${linuxPoll.POLLNVAL}
  %invalidFd = icmp ne i32 %nval, 0
  %reported = select i1 %invalidFd, i32 ${linuxPoll.POLLERR}, i32 %wide
  %payload = getelementptr %gb.heap, ptr %object, i32 1
  %target = getelementptr %gb.pollentry, ptr %payload, i32 0, i32 2
  store i32 %reported, ptr %target
  %consumed = add i64 %j, 1
  br label %step
step:
  %taken = phi i64 [%j, %lookup], [%consumed, %update]
  %inc = add i64 %i, 1
  br label %publish
finish:
  %answer = phi i32 [%error, %checked], [%failureCode, %failure], [0, %success], [%rc, %publish]
  call void @free(ptr %fds)
  ret i32 %answer
}`;

const nonblocking = 0o4000;
const nativeFcntl = `declare i32 @fcntl(i32, i32, ...)`;
const nativeNonblocking = (nonblocking: number) => `define internal i32 @gb.nonblocking(i32 %fd) {
  %closed = icmp eq i32 %fd, -1
  br i1 %closed, label %stale, label %get
stale:
  ret i32 -2
get:
  %flags = call i32 (i32, i32, ...) @fcntl(i32 %fd, i32 3)
  %failed = icmp slt i32 %flags, 0
  br i1 %failed, label %error, label %check
check:
  %next = or i32 %flags, ${nonblocking}
  %same = icmp eq i32 %flags, %next
  br i1 %same, label %done, label %set
set:
  %status = call i32 (i32, i32, ...) @fcntl(i32 %fd, i32 4, i32 %next)
  %ok = icmp eq i32 %status, 0
  br i1 %ok, label %done, label %error
done:
  ret i32 0
error:
  ret i32 -3
}`;

function nativeTransfer(op: 'read' | 'write', errno: string, again: number) {
	return `define internal i32 @gb.${op}.once(i32 %fd, ptr %data, i32 %length, i32 %offset, i32 %count) {
  %closed = icmp eq i32 %fd, -1
  br i1 %closed, label %stale, label %range
stale:
  ret i32 -2
range:
  %start = icmp ule i32 %offset, %length
  %remaining = sub i32 %length, %offset
  %fits = icmp ule i32 %count, %remaining
  %valid = and i1 %start, %fits
  br i1 %valid, label %check, label %invalid
invalid:
  ret i32 -4
check:
  %empty = icmp eq i32 %count, 0
  br i1 %empty, label %zero, label %transfer
zero:
  ret i32 0
transfer:
  %ptr = getelementptr i8, ptr %data, i32 %offset
  %size = zext i32 %count to i64
  %n = call i64 @${op === 'read' ? 'read' : 'gb.guarded.write'}(i32 %fd, ptr %ptr, i64 %size)
  %failed = icmp slt i64 %n, 0
  br i1 %failed, label %error, label %done
error:
  %errno = call ptr @${errno}()
  %code = load i32, ptr %errno
  %again = icmp eq i32 %code, ${again}
  %interrupted = icmp eq i32 %code, 4
  %other = select i1 %interrupted, i32 -6, i32 -3
  %status = select i1 %again, i32 -5, i32 %other
  ret i32 %status
done:
  %result = trunc i64 %n to i32
  ret i32 %result
}`;
}

const nativeSignalMask = 'declare i32 @pthread_sigmask(i32, ptr, ptr)';
const nativeSignalOwner = '@gb.signalOwner = internal global ptr null';
const nativeSignals = `declare i32 @sigaddset(ptr, i32)
declare i32 @signalfd(i32, ptr, i32)
@gb.unblock = internal global [16 x i64] zeroinitializer
define internal i32 @gb.signals(ptr %object, i32 %interrupt, i32 %terminate) {
  %owner = load ptr, ptr @gb.signalOwner
  %free = icmp eq ptr %owner, null
  br i1 %free, label %setup, label %busy
busy:
  ret i32 -5
setup:
  %mask = alloca [16 x i64]
  %old = alloca [16 x i64]
  store [16 x i64] zeroinitializer, ptr %mask
  call i32 @sigaddset(ptr %mask, i32 %interrupt)
  call i32 @sigaddset(ptr %mask, i32 %terminate)
  %rc = call i32 @pthread_sigmask(i32 0, ptr %mask, ptr %old)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %open, label %error
open:
  %prior = load i64, ptr %old
  %inverse = xor i64 %prior, -1
  %requested = load i64, ptr %mask
  %added = and i64 %requested, %inverse
  store i64 %added, ptr @gb.unblock
  store ptr %object, ptr @gb.signalOwner
  %fd = call i32 @signalfd(i32 -1, ptr %mask, i32 ${0o2000000 | 0o4000})
  %failed = icmp slt i32 %fd, 0
  br i1 %failed, label %rollback, label %done
rollback:
  call i32 @gb.signals.release(ptr %object)
  br label %error
error:
  ret i32 -3
done:
  ret i32 %fd
}
define internal i32 @gb.signals.release(ptr %object) {
  %owner = load ptr, ptr @gb.signalOwner
  %active = icmp eq ptr %owner, %object
  br i1 %active, label %restore, label %skip
restore:
  store ptr null, ptr @gb.signalOwner
  %rc = call i32 @pthread_sigmask(i32 1, ptr @gb.unblock, ptr null)
  ret i32 %rc
skip:
  ret i32 0
}`;

const nativeReadSignal = (darwin: boolean) => `define internal i32 @gb.readSignal(ptr %object, i32 %fd) {
  %owner = load ptr, ptr @gb.signalOwner
  %active = icmp eq ptr %owner, %object
  br i1 %active, label %read, label %invalid
invalid:
  %closed = icmp eq i32 %fd, -1
  %error = select i1 %closed, i32 -2, i32 -4
  ret i32 %error
read:
${darwin ? darwinReadSignal : `  %info = alloca [16 x i64]
  %n = call i32 @gb.read.once(i32 %fd, ptr %info, i32 128, i32 0, i32 128)
  %full = icmp eq i32 %n, 128
  br i1 %full, label %done, label %failure
failure:
  %negative = icmp slt i32 %n, 0
  %status = select i1 %negative, i32 %n, i32 -3
  ret i32 %status
done:
  %signal = load i32, ptr %info
  ret i32 %signal`}
}`;

const nativePipeGuard = `declare i32 @sigpending(ptr)
declare i32 @sigtimedwait(ptr, ptr, ptr)
define internal i64 @gb.guarded.write(i32 %fd, ptr %data, i64 %size) {
  %mask = alloca [16 x i64]
  %old = alloca [16 x i64]
  %pending = alloca [16 x i64]
  %timeout = alloca [2 x i64]
  store [16 x i64] zeroinitializer, ptr %mask
  store i64 4096, ptr %mask
  %errno = call ptr @__errno_location()
  %block = call i32 @pthread_sigmask(i32 0, ptr %mask, ptr %old)
  %blocked = icmp eq i32 %block, 0
  br i1 %blocked, label %check, label %failure
check:
  %status = call i32 @sigpending(ptr %pending)
  %ok = icmp eq i32 %status, 0
  br i1 %ok, label %transfer, label %abort
abort:
  call i32 @pthread_sigmask(i32 2, ptr %old, ptr null)
  br label %failure
failure:
  store i32 5, ptr %errno
  ret i64 -1
transfer:
  %bits = load i64, ptr %pending
  %pipe = and i64 %bits, 4096
  %clear = icmp eq i64 %pipe, 0
  %n = call i64 @write(i32 %fd, ptr %data, i64 %size)
  %saved = load i32, ptr %errno
  %failed = icmp slt i64 %n, 0
  %epipe = icmp eq i32 %saved, 32
  %broken = and i1 %failed, %epipe
  %progress = icmp sgt i64 %n, 0
  %partial = icmp ult i64 %n, %size
  %short = and i1 %progress, %partial
  %maySignal = or i1 %broken, %short
  %consume = and i1 %maySignal, %clear
  br i1 %consume, label %drain, label %restore
drain:
  store [2 x i64] zeroinitializer, ptr %timeout
  %signal = call i32 @sigtimedwait(ptr %mask, ptr null, ptr %timeout)
  %missed = icmp slt i32 %signal, 0
  %code = load i32, ptr %errno
  %eintr = icmp eq i32 %code, 4
  %retry = and i1 %missed, %eintr
  br i1 %retry, label %drain, label %restore
restore:
  call i32 @pthread_sigmask(i32 2, ptr %old, ptr null)
  store i32 %saved, ptr %errno
  ret i64 %n
}`;

const nativeClock = `declare i32 @clock_gettime(i32, ptr)
define internal double @gb.clock(i32 %id) {
entry:
  %time = alloca { i64, i64 }, align 8
  %status = call i32 @clock_gettime(i32 %id, ptr %time)
  %ok = icmp eq i32 %status, 0
  br i1 %ok, label %read, label %failure
read:
  %sec = load i64, ptr %time
  %fraction = getelementptr i64, ptr %time, i64 1
  %ns = load i64, ptr %fraction
  %epoch = icmp sge i64 %sec, 0
  %range = icmp ult i64 %ns, 1000000000
  %valid = and i1 %epoch, %range
  br i1 %valid, label %convert, label %failure
convert:
  %seconds = sitofp i64 %sec to double
  %nanos = sitofp i64 %ns to double
  %whole = fmul double %seconds, 1000.0
  %part = fdiv double %nanos, 1000000.0
  %ms = fadd double %whole, %part
  ret double %ms
failure:
  ret double -3.0
}`;

const memchr = 'declare ptr @memchr(ptr, i32, i64)';

const nativePath = `entry:
  %len = zext i32 %length to i64
  %nul = call ptr @memchr(ptr %path, i32 0, i64 %len)
  %valid = icmp eq ptr %nul, null
  br i1 %valid, label %allocate, label %invalid
invalid:
  ret i32 -2
allocate:
  %space = add i64 %len, 1
  %name = call ptr @malloc(i64 %space)
  %oom = icmp eq ptr %name, null
  br i1 %oom, label %failure, label %open
open:
  call void @llvm.memcpy.p0.p0.i64(ptr %name, ptr %path, i64 %len, i1 false)
  %end = getelementptr i8, ptr %name, i64 %len
  store i8 0, ptr %end
`;

const nativeOpen = 'declare i32 @open(ptr, i32, ...)';

function nativeLock(closeOnExec: number) {
	const createReadWrite = 0o100 | 2;
	const exclusiveNonblocking = 2 | 4;
	return `declare i32 @flock(i32, i32)
define internal i32 @gb.tryLock(ptr %path, i32 %length) {
${nativePath}  %fd = call i32 (ptr, i32, ...) @open(ptr %name, i32 ${createReadWrite | closeOnExec}, i32 ${0o600})
  call void @free(ptr %name)
  %missing = icmp slt i32 %fd, 0
  br i1 %missing, label %failure, label %lock
lock:
  %status = call i32 @flock(i32 %fd, i32 ${exclusiveNonblocking})
  %ok = icmp eq i32 %status, 0
  br i1 %ok, label %held, label %release
held:
  ret i32 %fd
release:
  %errno = call ptr @__errno_location()
  %code = load i32, ptr %errno
  call i32 @close(i32 %fd)
  %busy = icmp eq i32 %code, 11
  %result = select i1 %busy, i32 -5, i32 -3
  ret i32 %result
failure:
  ret i32 -3
}`;
}

const nativeFile = `
declare ptr @fopen(ptr, ptr)
declare i64 @fread(ptr, i64, i64, ptr)
declare i64 @fwrite(ptr, i64, i64, ptr)
declare i32 @fgetc(ptr)
declare i32 @feof(ptr)
declare i32 @ferror(ptr)
declare i32 @fclose(ptr)
@gb.rb = private constant [3 x i8] c"rb\\00"
@gb.wb = private constant [3 x i8] c"wb\\00"
define internal i32 @gb.file(ptr %path, i32 %length, ptr %data, i32 %size, i1 %read) {
${nativePath}  %mode = select i1 %read, ptr @gb.rb, ptr @gb.wb
  %file = call ptr @fopen(ptr %name, ptr %mode)
  call void @free(ptr %name)
  %missing = icmp eq ptr %file, null
  %limit = zext i32 %size to i64
  %transfer = select i1 %read, ptr @fread, ptr @fwrite
  br i1 %missing, label %failure, label %loop
loop:
  %offset = phi i64 [ 0, %open ], [ %next, %progress ]
  %count = trunc i64 %offset to i32
  %remaining = sub i64 %limit, %offset
  %full = icmp eq i64 %remaining, 0
  br i1 %full, label %complete, label %step
step:
  %start = getelementptr i8, ptr %data, i64 %offset
  %n = call i64 %transfer(ptr %start, i64 1, i64 %remaining, ptr %file)
  %err = call i32 @ferror(ptr %file)
  %ok = icmp eq i32 %err, 0
  br i1 %ok, label %progress, label %close
progress:
  %next = add i64 %offset, %n
  %stalled = icmp eq i64 %n, 0
  br i1 %stalled, label %check, label %loop
complete:
  br i1 %read, label %probe, label %close
probe:
  %extra = call i32 @fgetc(ptr %file)
  %more = icmp sge i32 %extra, 0
  br i1 %more, label %close, label %check
check:
  %eof = call i32 @feof(ptr %file)
  %ended = icmp ne i32 %eof, 0
  %done = and i1 %read, %ended
  %result = select i1 %done, i32 %count, i32 -3
  br label %close
close:
  %status = phi i32 [ %result, %check ], [ -2, %probe ], [ %count, %complete ], [ -3, %step ]
  %error = call i32 @ferror(ptr %file)
  %closed = call i32 @fclose(ptr %file)
  %errors = or i32 %error, %closed
  %success = icmp eq i32 %errors, 0
  %final = select i1 %success, i32 %status, i32 -3
  ret i32 %final
failure:
  ret i32 -3
}`;

const nativeRandom = `declare extern_weak i32 @getentropy(ptr, i64)
define internal i32 @gb.random(ptr %data, i32 %length) {
entry:
  %missing = icmp eq ptr @getentropy, null
  %size = zext i32 %length to i64
  br i1 %missing, label %unsupported, label %fill
unsupported:
  ret i32 -1
fill:
  %offset = phi i64 [ 0, %entry ], [ %next, %check ]
  %start = getelementptr i8, ptr %data, i64 %offset
  %remaining = sub i64 %size, %offset
  %last = icmp ule i64 %remaining, 256
  %chunk = select i1 %last, i64 %remaining, i64 256
  %status = call i32 @getentropy(ptr %start, i64 %chunk)
  %ok = icmp eq i32 %status, 0
  br i1 %ok, label %check, label %failure
failure:
  ret i32 -3
check:
  %next = add i64 %offset, %chunk
  br i1 %last, label %done, label %fill
done:
  ret i32 %length
}`;

const nativeArguments = `@gb.argc = internal global i32 -1
@gb.argv = internal global ptr null`;

const nativeLookup = `declare i64 @strlen(ptr)
define internal i32 @gb.lookup(ptr %value, ptr %data, i32 %capacity) {
entry:
  %missing = icmp eq ptr %value, null
  br i1 %missing, label %absent, label %measure
absent:
  ret i32 -4
measure:
  %size = call i64 @strlen(ptr %value)
  %large = icmp ugt i64 %size, 2147483639
  br i1 %large, label %fail, label %check
check:
  %length = trunc i64 %size to i32
  %query = icmp eq i32 %capacity, 0
  br i1 %query, label %done, label %verify
verify:
  %same = icmp eq i32 %length, %capacity
  br i1 %same, label %copy, label %fail
copy:
  call void @llvm.memcpy.p0.p0.i64(ptr %data, ptr %value, i64 %size, i1 false)
  br label %done
done:
  ret i32 %length
fail:
  ret i32 -3
}`;

const nativeEnvironment = `declare ptr @getenv(ptr)
define internal i32 @gb.environment(ptr %name, i32 %length, ptr %data, i32 %capacity) {
entry:
  %size = zext i32 %length to i64
  %empty = icmp eq i32 %length, 0
  %nul = call ptr @memchr(ptr %name, i32 0, i64 %size)
  %equals = call ptr @memchr(ptr %name, i32 61, i64 %size)
  %hasnul = icmp ne ptr %nul, null
  %hasequals = icmp ne ptr %equals, null
  %bad = or i1 %hasnul, %hasequals
  %invalid = or i1 %bad, %empty
  br i1 %invalid, label %reject, label %allocate
reject:
  ret i32 -2
allocate:
  %bytes = add i64 %size, 1
  %key = call ptr @calloc(i64 1, i64 %bytes)
  %failed = icmp eq ptr %key, null
  br i1 %failed, label %fail, label %read
fail:
  ret i32 -3
read:
  call void @llvm.memcpy.p0.p0.i64(ptr %key, ptr %name, i64 %size, i1 false)
  %value = call ptr @getenv(ptr %key)
  %result = call i32 @gb.lookup(ptr %value, ptr %data, i32 %capacity)
  call void @free(ptr %key)
  ret i32 %result
}`;

const nativeWrite = `declare ptr @signal(i32, ptr)
define internal i32 @gb.write(i32 %fd, ptr %data, i32 %length) {
entry:
  %empty = icmp eq i32 %length, 0
  br i1 %empty, label %done.empty, label %begin
done.empty:
  ret i32 0
begin:
  %previous = call ptr @signal(i32 13, ptr inttoptr (i64 1 to ptr))
  %failed = icmp eq ptr %previous, inttoptr (i64 -1 to ptr)
  %size = zext i32 %length to i64
  br i1 %failed, label %failure, label %check
check:
  %offset = phi i64 [ 0, %begin ], [ %next, %transfer ]
  %done = icmp eq i64 %offset, %size
  br i1 %done, label %finish, label %transfer
transfer:
  %start = getelementptr i8, ptr %data, i64 %offset
  %remaining = sub i64 %size, %offset
  %written = call i64 @write(i32 %fd, ptr %start, i64 %remaining)
  %next = add i64 %offset, %written
  %progress = icmp sgt i64 %written, 0
  br i1 %progress, label %check, label %finish
finish:
  %result = phi i32 [ %length, %check ], [ -3, %transfer ]
  call ptr @signal(i32 13, ptr %previous)
  ret i32 %result
failure:
  ret i32 -3
}`;

const emptyFlush = 'define internal void @gb.flush() { ret void }';

const nativeOutput = `declare i32 @isatty(i32)
declare i32 @atexit(ptr)
declare void @_Exit(i32) noreturn
@gb.output = internal global [4096 x i8] zeroinitializer
@gb.used = internal global i32 0
@gb.limit = internal global i32 -1

define internal void @gb.writeOutput(ptr %data, i32 %size) {
  %written = call i32 @gb.write(i32 1, ptr %data, i32 %size)
  %complete = icmp eq i32 %written, %size
  br i1 %complete, label %done, label %failure
failure:
  call void @_Exit(i32 1)
  unreachable
done:
  ret void
}

define internal void @gb.flush() {
  %size = load i32, ptr @gb.used
  store i32 0, ptr @gb.used
  call void @gb.writeOutput(ptr @gb.output, i32 %size)
  ret void
}

define internal void @out_buffer(ptr %data, i32 %size) {
entry:
  %limit = load i32, ptr @gb.limit
  %first = icmp eq i32 %limit, -1
  br i1 %first, label %init, label %check
init:
  %tty = call i32 @isatty(i32 1)
  %status = call i32 @atexit(ptr @gb.flush)
  %flags = or i32 %tty, %status
  %buffered = icmp eq i32 %flags, 0
  %capacity = select i1 %buffered, i32 4096, i32 0
  store i32 %capacity, ptr @gb.limit
  br label %check
check:
  %max = phi i32 [ %limit, %entry ], [ %capacity, %init ]
  %used = load i32, ptr @gb.used
  %room = sub i32 %max, %used
  %fits = icmp ule i32 %size, %room
  br i1 %fits, label %append, label %flush
flush:
  call void @gb.flush()
  %large = icmp uge i32 %size, %max
  br i1 %large, label %direct, label %append
direct:
  call void @gb.writeOutput(ptr %data, i32 %size)
  ret void
append:
  %offset = phi i32 [ %used, %check ], [ 0, %flush ]
  %start = getelementptr i8, ptr @gb.output, i32 %offset
  %length = zext i32 %size to i64
  call void @llvm.memcpy.p0.p0.i64(ptr %start, ptr %data, i64 %length, i1 false)
  %next = add i32 %offset, %size
  store i32 %next, ptr @gb.used
  ret void
}`;

const wasmOutput = 'declare void @out_buffer(ptr, i32) "wasm-import-module"="env" "wasm-import-name"="out_buffer"';

const integerOutput = `define internal void @gb.out.integer(i64 %value, i1 %signed) {
entry:
  %buffer = alloca [21 x i8]
  %negative = icmp slt i64 %value, 0
  %minus = and i1 %signed, %negative
  %absolute = sub i64 0, %value
  %magnitude = select i1 %minus, i64 %absolute, i64 %value
  br label %digit
digit:
  %number = phi i64 [ %magnitude, %entry ], [ %quotient, %digit ]
  %end = phi i32 [ 21, %entry ], [ %index, %digit ]
  %quotient = udiv i64 %number, 10
  %remainder = urem i64 %number, 10
  %ascii = add i64 %remainder, 48
  %byte = trunc i64 %ascii to i8
  %index = sub i32 %end, 1
  %slot = getelementptr i8, ptr %buffer, i32 %index
  store i8 %byte, ptr %slot
  %done = icmp eq i64 %quotient, 0
  br i1 %done, label %sign, label %digit
sign:
  br i1 %minus, label %prefix, label %write
prefix:
  %start = sub i32 %index, 1
  %first = getelementptr i8, ptr %buffer, i32 %start
  store i8 45, ptr %first
  br label %write
write:
  %data = phi ptr [ %first, %prefix ], [ %slot, %sign ]
  %offset = phi i32 [ %start, %prefix ], [ %index, %sign ]
  %size = sub i32 21, %offset
  call void @out_buffer(ptr %data, i32 %size)
  ret void
}`;

const floatOutput = `declare double @strtod(ptr, ptr)
declare i32 @atoi(ptr)
declare i64 @strtoull(ptr, ptr, i32)
@.float.scientific = private unnamed_addr constant [5 x i8] c"%.*e\\00"
@.float.candidate = private unnamed_addr constant [8 x i8] c"%llue%d\\00"
@.float.integer = private unnamed_addr constant [5 x i8] c"%llu\\00"
@.float.fraction = private unnamed_addr constant [4 x i8] c".%s\\00"
@.float.exponent = private unnamed_addr constant [5 x i8] c"e%+d\\00"
@.float.nan = private unnamed_addr constant [4 x i8] c"NaN\\00"
@.float.infinity = private unnamed_addr constant [9 x i8] c"Infinity\\00"
define internal void @gb.format.byte(ptr %output, ptr %length, i32 %character) {
entry:
  %index = load i32, ptr %length
  %address = getelementptr i8, ptr %output, i32 %index
  %byte = trunc i32 %character to i8
  store i8 %byte, ptr %address
  %next = add i32 %index, 1
  store i32 %next, ptr %length
  ret void
}
define internal void @gb.format.text(ptr %output, ptr %length, ptr %format, ptr %text) {
entry:
  %index = load i32, ptr %length
  %address = getelementptr i8, ptr %output, i32 %index
  %count = call i32 (ptr, i64, ptr, ...) @snprintf(ptr %address, i64 24, ptr %format, ptr %text)
  %next = add i32 %index, %count
  store i32 %next, ptr %length
  ret void
}
define internal i32 @gb.format.float(double %number, ptr %output) {
entry:
  %length = alloca i32
  store i32 0, ptr %length
  %buffer = alloca [32 x i8], align 1
  %nan = fcmp uno double %number, %number
  br i1 %nan, label %print.nan, label %ordered

print.nan:
  %nan.length = call i32 (ptr, i64, ptr, ...) @snprintf(ptr %output, i64 32, ptr @.float.nan)
  ret i32 %nan.length

ordered:
  %zero = fcmp oeq double %number, 0.0
  br i1 %zero, label %print.zero, label %nonzero

print.zero:
  store i8 48, ptr %output
  ret i32 1

nonzero:
  %negative = fcmp olt double %number, 0.0
  br i1 %negative, label %sign, label %magnitude

sign:
  %negated = fneg double %number
  call void @gb.format.byte(ptr %output, ptr %length, i32 45)
  br label %magnitude

magnitude:
  %absolute = phi double [ %number, %nonzero ], [ %negated, %sign ]
  %infinite = fcmp oeq double %absolute, 0x7FF0000000000000
  %bits = bitcast double %absolute to i64
  %fraction.bits = and i64 %bits, 4503599627370495
  %asymmetric.interval = icmp eq i64 %fraction.bits, 0
  br i1 %infinite, label %print.infinity, label %digits

print.infinity:
  call void @gb.format.text(ptr %output, ptr %length, ptr @.float.infinity, ptr null)
  br label %finish

digits:
  %precision = phi i32 [ 0, %magnitude ], [ %more, %next.precision ]
  %power = phi i64 [ 1, %magnitude ], [ %next.power, %next.precision ]
  call i32 (ptr, i64, ptr, ...) @snprintf(ptr %buffer, i64 32, ptr @.float.scientific, i32 %precision, double %absolute)
  %parsed = call double @strtod(ptr %buffer, ptr null)
  %matches = fcmp oeq double %absolute, %parsed
  %more = add i32 %precision, 1
  %use.digits = or i1 %matches, %asymmetric.interval
  br i1 %use.digits, label %prepare.digits, label %next.precision

prepare.digits:
  %point = icmp ne i32 %precision, 0
  %prefix = select i1 %point, i32 2, i32 1
  %offset = add i32 %precision, %prefix
  %exponent.mark = getelementptr i8, ptr %buffer, i32 %offset
  %exponent.text = getelementptr i8, ptr %exponent.mark, i32 1
  %exponent = call i32 @atoi(ptr %exponent.text)
  store i8 0, ptr %exponent.mark
  %head = load i8, ptr %buffer
  %dot = getelementptr i8, ptr %buffer, i32 1
  %significand = select i1 %point, ptr %dot, ptr %buffer
  store i8 %head, ptr %significand
  br i1 %matches, label %format, label %neighbor

neighbor:
  %digits.int = call i64 @strtoull(ptr %significand, ptr null, i32 10)
  %too.high = fcmp ogt double %parsed, %absolute
  %at.decade = icmp eq i64 %digits.int, %power
  %cross.decade = and i1 %at.decade, %too.high
  %scaled = mul i64 %digits.int, 10
  %base = select i1 %cross.decade, i64 %scaled, i64 %digits.int
  %step = select i1 %too.high, i64 -1, i64 1
  %adjacent = add i64 %base, %step
  %scale = sub i32 %exponent, %precision
  %scale.adjustment = zext i1 %cross.decade to i32
  %neighbor.scale = sub i32 %scale, %scale.adjustment
  call i32 (ptr, i64, ptr, ...) @snprintf(ptr %buffer, i64 32, ptr @.float.candidate, i64 %adjacent, i32 %neighbor.scale)
  %neighbor.number = call double @strtod(ptr %buffer, ptr null)
  %neighbor.matches = fcmp oeq double %absolute, %neighbor.number
  br i1 %neighbor.matches, label %neighbor.digits, label %next.precision

next.precision:
  %next.power = mul i64 %power, 10
  br label %digits

neighbor.digits:
  %neighbor.count = call i32 (ptr, i64, ptr, ...) @snprintf(ptr %buffer, i64 32, ptr @.float.integer, i64 %adjacent)
  %neighbor.place = add i32 %neighbor.scale, %neighbor.count
  %neighbor.exponent = sub i32 %neighbor.place, 1
  br label %format

format:
  %text = phi ptr [ %significand, %prepare.digits ], [ %buffer, %neighbor.digits ]
  %count = phi i32 [ %more, %prepare.digits ], [ %neighbor.count, %neighbor.digits ]
  %place = phi i32 [ %exponent, %prepare.digits ], [ %neighbor.exponent, %neighbor.digits ]
  %small = icmp slt i32 %place, -6
  %large = icmp sge i32 %place, 21
  %scientific = or i1 %small, %large
  br i1 %scientific, label %print.scientific, label %print.fixed

print.scientific:
  %first = load i8, ptr %text
  %digit = zext i8 %first to i32
  call void @gb.format.byte(ptr %output, ptr %length, i32 %digit)
  %fraction = icmp ugt i32 %count, 1
  br i1 %fraction, label %print.fraction, label %print.exponent

print.fraction:
  %tail = getelementptr i8, ptr %text, i32 1
  call void @gb.format.text(ptr %output, ptr %length, ptr @.float.fraction, ptr %tail)
  br label %print.exponent

print.exponent:
  %written = load i32, ptr %length
  %suffix = getelementptr i8, ptr %output, i32 %written
  %digits.length = call i32 (ptr, i64, ptr, ...) @snprintf(ptr %suffix, i64 8, ptr @.float.exponent, i32 %place)
  %total = add i32 %written, %digits.length
  ret i32 %total

print.fixed:
  %before.point = icmp sgt i32 %place, 0
  %start = select i1 %before.point, i32 %place, i32 0
  %one.past.last = sub i32 %place, %count
  %after.point = icmp slt i32 %one.past.last, -1
  %end = select i1 %after.point, i32 %one.past.last, i32 -1
  br label %fixed.digits

fixed.digits:
  %position = phi i32 [ %start, %print.fixed ], [ %next, %fixed.continue ]
  %index = sub i32 %place, %position
  %in.range = icmp ult i32 %index, %count
  br i1 %in.range, label %fixed.load, label %fixed.digit

fixed.load:
  %address = getelementptr i8, ptr %text, i32 %index
  %byte = load i8, ptr %address
  %character = zext i8 %byte to i32
  br label %fixed.digit

fixed.digit:
  %ch = phi i32 [ 48, %fixed.digits ], [ %character, %fixed.load ]
  call void @gb.format.byte(ptr %output, ptr %length, i32 %ch)
  %next = sub i32 %position, 1
  %done = icmp eq i32 %next, %end
  br i1 %done, label %fixed.end, label %fixed.check.point

fixed.check.point:
  %decimal.point = icmp eq i32 %position, 0
  br i1 %decimal.point, label %fixed.point, label %fixed.continue

fixed.point:
  call void @gb.format.byte(ptr %output, ptr %length, i32 46)
  br label %fixed.continue

fixed.continue:
  br label %fixed.digits

fixed.end:
  br label %finish

finish:
  %output.length = load i32, ptr %length
  ret i32 %output.length
}`;

function nativeSocket(closeOnExec: number) {
	return `declare i32 @inet_pton(i32, ptr, ptr)
declare i16 @htons(i16)
define internal i32 @gb.socket(ptr %text, i32 %length, i32 %port, ptr %addr) {
  %short = icmp ule i32 %length, 15
  %allowed = icmp sge i32 %port, 0
  %fits = and i1 %short, %allowed
  br i1 %fits, label %check, label %invalid
check:
  %len = zext i32 %length to i64
  %nul = call ptr @memchr(ptr %text, i32 0, i64 %len)
  %valid = icmp eq ptr %nul, null
  br i1 %valid, label %parse, label %invalid
parse:
  %name = alloca [16 x i8]
  store [16 x i8] zeroinitializer, ptr %name
  call void @llvm.memcpy.p0.p0.i64(ptr %name, ptr %text, i64 %len, i1 false)
  store [4 x i32] zeroinitializer, ptr %addr
  store i16 2, ptr %addr
  %port16 = trunc i32 %port to i16
  %network = call i16 @htons(i16 %port16)
  %slot = getelementptr i16, ptr %addr, i32 1
  store i16 %network, ptr %slot
  %ip = getelementptr i32, ptr %addr, i32 1
  %parsed = call i32 @inet_pton(i32 2, ptr %name, ptr %ip)
  %ok = icmp eq i32 %parsed, 1
  br i1 %ok, label %open, label %invalid
invalid:
  ret i32 -4
open:
  %fd = call i32 @socket(i32 2, i32 ${1 | nonblocking | closeOnExec}, i32 0)
  %bad = icmp slt i32 %fd, 0
  %result = select i1 %bad, i32 -3, i32 %fd
  ret i32 %result
}`;
}

function nativeSocketOperation(op: 'bind' | 'connect') {
	const inProgress = op === 'connect' ? `  %location = call ptr @__errno_location()
  %errno = load i32, ptr %location
  %pending = icmp eq i32 %errno, 115
  br i1 %pending, label %result, label %cleanup` : '  br label %cleanup';
	return `define internal i32 @gb.${op}(ptr %text, i32 %length, i32 %port) {
  %addr = alloca [4 x i32]
  %fd = call i32 @gb.socket(ptr %text, i32 %length, i32 %port, ptr %addr)
  %failed = icmp slt i32 %fd, 0
  br i1 %failed, label %result, label %start
start:
  %rc = call i32 @${op}(i32 %fd, ptr %addr, i32 16)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %result, label %checkError
checkError:
${inProgress}
cleanup:
  call i32 @close(i32 %fd)
  ret i32 -3
result:
  ret i32 %fd
}`;
}

const checkSocket = `  %closed = icmp slt i32 %fd, 0
  br i1 %closed, label %stale, label %start
stale:
  ret i32 -2
start:`;

const socketError = `error:
  %location = call ptr @__errno_location()
  %errno = load i32, ptr %location
  %interrupted = icmp eq i32 %errno, 4
  %failure = select i1 %interrupted, i32 -6, i32 -3`;

function nativeAccept(closeOnExec: number) {
	return `declare i32 @accept4(i32, ptr, ptr, i32)
define internal i32 @gb.accept(i32 %fd) {
${checkSocket}
  %client = call i32 @accept4(i32 %fd, ptr null, ptr null, i32 ${nonblocking | closeOnExec})
  %ok = icmp sge i32 %client, 0
  br i1 %ok, label %success, label %error
success:
  ret i32 %client
${socketError}
  %again = icmp eq i32 %errno, 11
  %code = select i1 %again, i32 -5, i32 %failure
  ret i32 %code
}`;
}

const nativeLocalPort = `declare i32 @getsockname(i32, ptr, ptr)
declare i16 @ntohs(i16)
define internal i32 @gb.localPortHost(i32 %fd) {
${checkSocket}
  %addr = alloca [4 x i32]
  %size = alloca i32
  store i32 16, ptr %size
  %rc = call i32 @getsockname(i32 %fd, ptr %addr, ptr %size)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %family, label %error
family:
  %domain = load i16, ptr %addr
  %inet = icmp eq i16 %domain, 2
  br i1 %inet, label %success, label %error
success:
  %slot = getelementptr i16, ptr %addr, i32 1
  %network = load i16, ptr %slot
  %port = call i16 @ntohs(i16 %network)
  %result = zext i16 %port to i32
  ret i32 %result
error:
  ret i32 -3
}`;

const nativeFinish = `declare i32 @getsockopt(i32, i32, i32, ptr, ptr)
define internal i32 @gb.finishHost(i32 %fd) {
${checkSocket}
  %size = alloca i32
  %status = alloca i32
  store i32 4, ptr %size
  %rc = call i32 @getsockopt(i32 %fd, i32 1, i32 4, ptr %status, ptr %size)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %check, label %error
check:
  %value = load i32, ptr %status
  %clear = icmp eq i32 %value, 0
  %code = select i1 %clear, i32 0, i32 -3
  ret i32 %code
${socketError}
  ret i32 %failure
}`;

const nativePeer = `declare i32 @getpeername(i32, ptr, ptr)
define internal i32 @gb.peerHost(i32 %fd) {
${checkSocket}
  %size = alloca i32
  %addr = alloca [4 x i32]
  store i32 16, ptr %size
  %result = call i32 @getpeername(i32 %fd, ptr %addr, ptr %size)
  %connected = icmp eq i32 %result, 0
  br i1 %connected, label %success, label %error
success:
  ret i32 0
${socketError}
  %pending = icmp eq i32 %errno, 107
  %code = select i1 %pending, i32 -5, i32 %failure
  ret i32 %code
}`;

function nativeUnixSocket(closeOnExec: number) {
	return `define internal i32 @gb.unix.socket(ptr %text, i32 %length, ptr %addr) {
  %last = sub i32 %length, 1
  %fits = icmp ult i32 %last, 107
  br i1 %fits, label %check, label %invalid
check:
  %len = zext i32 %length to i64
  %nul = call ptr @memchr(ptr %text, i32 0, i64 %len)
  %valid = icmp eq ptr %nul, null
  br i1 %valid, label %open, label %invalid
invalid:
  ret i32 -4
open:
  store i16 1, ptr %addr
  %path = getelementptr i8, ptr %addr, i32 2
  call void @llvm.memcpy.p0.p0.i64(ptr %path, ptr %text, i64 %len, i1 false)
  %end = getelementptr i8, ptr %path, i64 %len
  store i8 0, ptr %end
  %fd = call i32 @socket(i32 1, i32 ${1 | nonblocking | closeOnExec}, i32 0)
  %bad = icmp slt i32 %fd, 0
  %result = select i1 %bad, i32 -3, i32 %fd
  ret i32 %result
}`;
}

function nativeUnixOperation(op: 'bind' | 'connect') {
	const noFollowArm64 = 0o100000, noFollowX64 = 0o400000;
	const dupFdCloexec = 1030;
	const reserve = `  %reserve = call i32 (i32, i32, ...) @fcntl(i32 %fd, i32 ${dupFdCloexec}, i32 0)
  %available = icmp sge i32 %reserve, 0
  br i1 %available, label %bind, label %error
bind:
`;
	const pin = `  %path = getelementptr i8, ptr %addr, i32 2
  %pin = call i32 (i32, ptr, i32, ...) @openat(i32 -100, ptr %path, i32 ${0o10000000 | noFollowArm64 | noFollowX64 | 0o2000000})
  %pinned = icmp sge i32 %pin, 0
  br i1 %pinned, label %save, label %error
save:
  %slot = getelementptr i32, ptr %cell, i32 1
  store i32 %pin, ptr %slot
  %saved = getelementptr i32, ptr %cell, i32 2
  %bytes = add i32 %length, 1
  %len = zext i32 %bytes to i64
  call void @llvm.memcpy.p0.p0.i64(ptr %saved, ptr %path, i64 %len, i1 false)
`;
	return `define internal i32 @gb.unix.${op}(ptr %text, i32 %length, ptr %cell) {
  %addr = alloca [55 x i16]
  %fd = call i32 @gb.unix.socket(ptr %text, i32 %length, ptr %addr)
  %failed = icmp slt i32 %fd, 0
  br i1 %failed, label %result, label %start
start:
${op === 'bind' ? reserve : ''}  %size = add i32 %length, 3
  %rc = call i32 @${op}(i32 %fd, ptr %addr, i32 %size)
${op === 'bind' ? '  call i32 @close(i32 %reserve)\n' : ''}  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %success, label %error
success:
${op === 'bind' ? pin : ''}  br label %result
error:
${op === 'connect' ? `  %location = call ptr @__errno_location()
  %errno = load i32, ptr %location
  %again = icmp eq i32 %errno, 11
  %code = select i1 %again, i32 -5, i32 -3
` : ''}  call i32 @close(i32 %fd)
  ret i32 ${op === 'connect' ? '%code' : '-3'}
result:
  ret i32 %fd
}`;
}

const nativeUnixCleanup = `declare i32 @openat(i32, ptr, i32, ...)
declare i32 @statx(i32, ptr, i32, i32, ptr)
declare i32 @unlink(ptr)
@gb.emptyPath = private constant i8 0
define internal i32 @gb.unix.unlink(i32 %pin, ptr %path) {
  %owned = alloca [32 x i64]
  %current = alloca [32 x i64]
  %first = call i32 @statx(i32 %pin, ptr @gb.emptyPath, i32 4352, i32 257, ptr %owned)
  %known = icmp eq i32 %first, 0
  br i1 %known, label %lookup, label %error
lookup:
  %second = call i32 @statx(i32 -100, ptr %path, i32 256, i32 257, ptr %current)
  %found = icmp eq i32 %second, 0
  br i1 %found, label %check, label %missing
missing:
  %location = call ptr @__errno_location()
  %errno = load i32, ptr %location
  %gone = icmp eq i32 %errno, 2
  br i1 %gone, label %skip, label %error
check:
  %mask1 = load i32, ptr %owned
  %mask2 = load i32, ptr %current
  %both = and i32 %mask1, %mask2
  %fields = and i32 %both, 257
  %valid = icmp eq i32 %fields, 257
  br i1 %valid, label %compare, label %error
compare:
  %mode = getelementptr i8, ptr %current, i32 28
  %bits = load i16, ptr %mode
  %type = and i16 %bits, 61440
  %socket = icmp eq i16 %type, 49152
  %ino1 = getelementptr i8, ptr %owned, i32 32
  %ino2 = getelementptr i8, ptr %current, i32 32
  %a = load i64, ptr %ino1
  %b = load i64, ptr %ino2
  %inode = icmp eq i64 %a, %b
  %dev1 = getelementptr i8, ptr %owned, i32 136
  %dev2 = getelementptr i8, ptr %current, i32 136
  %c = load i64, ptr %dev1
  %d = load i64, ptr %dev2
  %device = icmp eq i64 %c, %d
  %same = and i1 %inode, %device
  %remove = and i1 %same, %socket
  br i1 %remove, label %unlink, label %skip
unlink:
  %result = call i32 @unlink(ptr %path)
  ret i32 %result
skip:
  ret i32 0
error:
  ret i32 -1
}
define internal i32 @gb.unix.cleanup(ptr %object, ptr %slot) {
  %header = getelementptr %gb.heap, ptr %object, i32 0, i32 2
  %length = load i32, ptr %header
  %bound = icmp ne i32 %length, 0
  br i1 %bound, label %cleanup, label %skip
cleanup:
  %saved = getelementptr i32, ptr %slot, i32 1
  %pin = load i32, ptr %saved
  %path = getelementptr i32, ptr %slot, i32 2
  %removed = call i32 @gb.unix.unlink(i32 %pin, ptr %path)
  %closed = call i32 @close(i32 %pin)
  %result = or i32 %removed, %closed
  ret i32 %result
skip:
  ret i32 0
}`;
