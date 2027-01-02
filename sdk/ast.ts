import type {
	BinaryNodeBase,
	MakeNodeMap,
	RootNodeBase,
	Token,
	UnaryNodeBase,
} from './index.js';

export interface RootNodeShape<Nodes extends { node: unknown }> {
	children: RootNodeBase<Nodes['node']>['children'];
}

export interface BinaryNodeShape<Nodes extends { node: unknown }> {
	children: BinaryNodeBase<Nodes['node']>['children'];
}

export interface UnaryNodeShape<Nodes extends { node: unknown }> {
	children: UnaryNodeBase<Nodes['node']>['children'];
}

export interface IdentifierNodeShape<ResolvedSymbol> {
	symbol: ResolvedSymbol;
}

export interface NumberNodeShape {
	value: number | bigint;
	float?: boolean;
}

export interface StringNodeShape {
	value?: string;
}

export interface LiteralNodeShape<Nodes extends { node: unknown }> {
	value: unknown;
	references?: Nodes['node'][];
}

export interface ConditionalNodeShape<Nodes extends { node: unknown }> {
	children: [Nodes['node'], Nodes['node'], (Nodes['node'] | undefined)?];
}

export interface CallNodeShape<Nodes extends { node: unknown }> {
	children: [Nodes['node'], Nodes['node'] | undefined];
}

export interface ScopedBlockNodeShape<Nodes extends { node: unknown }, Scope> extends RootNodeShape<Nodes> {
	statements: Nodes['node'][];
	scope: Scope;
}

export interface ParameterNodeShape<Nodes extends { node: unknown; label: unknown }, Variable> {
	children: [Nodes['label'] | undefined, Nodes['node'] | undefined, Nodes['node'] | undefined];
	label?: Nodes['label'];
	symbol: Variable;
	type?: Nodes['node'];
	value?: Nodes['node'];
}

export interface DefinitionNodeShape<Nodes extends { node: unknown; label: unknown }, Variable> {
	children: [Nodes['label'], Nodes['node'] | undefined, Nodes['node']];
	label: Nodes['label'];
	symbol: Variable;
	value: Nodes['node'];
	type?: Nodes['node'];
}

export interface ExternalNodeShape<Nodes extends { node: unknown; label: unknown }, Function> {
	children: [Nodes['label'], Nodes['node']];
	label: Nodes['label'];
	symbol: Function;
	type: Nodes['node'];
}

export interface FunctionNodeShape<Nodes extends { node: unknown; parameter: unknown }, Function> extends RootNodeShape<Nodes> {
	parameters?: Nodes['parameter'][];
	typeParameters?: Nodes['parameter'][];
	statements?: Nodes['node'][];
	symbol: Function;
	returnType?: Nodes['node'];
	returnTypes?: Nodes['node'][];
	returnRestType?: Nodes['node'];
	returnVariants?: Nodes['node'][][];
}

export interface NextNodeShape<Nodes extends { node: unknown }, Function> {
	children?: [Nodes['node'] | undefined];
	owner: Function;
	implicit?: true;
}

export interface AstContext {
	symbol: unknown;
	typeSymbol: unknown;
	variable: unknown;
	function: unknown;
	scope: unknown;
	resolvedType: unknown;
}

export interface CheckedAstType {
	readonly kind: string;
	readonly family?: string;
	readonly name?: string;
	readonly value?: unknown;
	readonly members?: readonly CheckedAstType[] | Readonly<Record<string, { readonly type?: CheckedAstType }>>;
	readonly size?: number;
	readonly elem?: CheckedAstType;
	readonly storage?: 'sparse' | 'either';
	readonly components?: readonly unknown[];
	readonly rest?: CheckedAstType;
	readonly elements?: readonly CheckedAstType[];
}

export function slotCapacityLimit(element: CheckedAstType): number {
	function layout(type: CheckedAstType): [number, number] {
		if (isNativeHandle(type)) return [8, 8];
		if (type.family === 'data') {
			let size = 0, align = 2;
			for (const field of Object.values(recordFields(type))) {
				if (!field.type) continue;
				const [width, boundary] = layout(field.type);
				align = Math.max(align, boundary);
				size = Math.ceil(size / boundary) * boundary + width;
			}
			return [Math.ceil(size / align) * align, align];
		}
		if (type.family === 'union')
			return type.members && !isRecordFields(type.members) && type.members.some(member => member.family === 'vector') ? [32, 16] : [16, 8];
		const size = type.family === 'string' || type.family === 'buffer' ? 8 :
			type.family === 'bool' || type.family === 'void' || type.family === 'char' ? 4 : Math.max(1, type.size ?? 4);
		return [size, size];
	}
	return Math.floor((2147483647 - 24) * 8 / (8 * Math.max(1, layout(element)[0]) + 1));
}

type RecordFields = Readonly<Record<string, { readonly type?: CheckedAstType }>>;

function isRecordFields(members: CheckedAstType['members']): members is RecordFields {
	return members !== undefined && !Array.isArray(members);
}

export function recordFields(type: CheckedAstType | undefined): RecordFields {
	return type?.family === 'data' && isRecordFields(type.members) ? type.members : {};
}

export function inlinePipeOrder(keys: readonly string[], names: readonly (string | undefined)[]) {
	if (keys.length !== names.length) return;
	const slots = new Map(keys.map((key, index) => [key, index]));
	const order: number[] = [];
	for (const name of names) {
		if (!name) return;
		const index = slots.get(name);
		if (index === undefined) return;
		order.push(index);
		slots.delete(name);
	}
	return order;
}

export function isNativeHandle(type: CheckedAstType): boolean {
	return type.family === 'data' && !!recordFields(type).__handle;
}

export function hasHandle(type: CheckedAstType | undefined, seen?: Set<CheckedAstType>): boolean {
	if (!type || seen?.has(type)) return false;
	if (type.family !== 'data' && type.family !== 'union' && type.family !== 'emission' &&
		type.family !== 'buffer' && type.family !== 'vector') return false;
	(seen ??= new Set()).add(type);
	switch (type.family) {
		case 'data':
			return isNativeHandle(type) || Object.values(recordFields(type)).some(member => hasHandle(member.type, seen));
		case 'union':
			return !!type.members && !isRecordFields(type.members) && type.members.some(member => hasHandle(member, seen));
		case 'emission':
			return !!type.elements?.some(member => hasHandle(member, seen)) || hasHandle(type.rest, seen);
		default:
			return hasHandle(type.elem, seen);
	}
}

type CheckedComparison = Pick<NumericOperationFacts<CheckedAstType>, 'floatType' | 'wide' | 'unsigned'>;

export interface NumericConversionRange {
	minimum: number;
	maximum: number;
	checked: boolean;
}

interface CheckedNumericCall {
	conversion?: { target: CheckedAstType; range: NumericConversionRange | undefined };
	intrinsic?: {
		readonly name?: string;
		readonly parameters?: readonly { readonly name?: string; readonly type?: CheckedAstType }[];
		readonly returnType?: CheckedAstType;
	};
}

export const resourceResults = Object.freeze({
	tryLockHost: 'union',
	signalsHost: 'union',
	readSignalHost: 'scalar',
	spawnHost: 'union',
	watchHost: 'union',
	signalHost: 'scalar',
	takeStreamHost: 'union',
	waitHost: 'scalar',
	bindHost: 'union',
	unixBindHost: 'union',
	unixConnectHost: 'union',
	listenHost: 'scalar',
	peerHost: 'scalar',
	connectHost: 'union',
	acceptHost: 'union',
	connectedHost: 'union',
	localPortHost: 'scalar',
	finishHost: 'scalar',
	pipeHost: 'union',
	checkHost: 'scalar',
	closeHost: 'scalar',
	nonblockingHost: 'scalar',
	readIntoHost: 'scalar',
	writeFromHost: 'scalar',
	pollHost: 'scalar',
	updateInterestHost: 'scalar',
} as const satisfies Record<string, 'scalar' | 'union'>);

export function isResourceHost(name: string | undefined): name is keyof typeof resourceResults {
	return name !== undefined && Object.hasOwn(resourceResults, name);
}

export interface CheckedCall<Node> {
	readonly arguments: readonly (Node | undefined)[];
	readonly evaluationOrder: readonly number[];
	readonly defaulted: readonly number[];
	readonly target?: number;
	readonly constant?: number;
	readonly spread?: true;
	readonly inputs?: readonly CheckedAstType[];
	readonly intrinsic?: NonNullable<CheckedNumericCall['intrinsic']>;
	readonly output?: true;
	readonly exit?: true;
	readonly clock?: 'monotonicHost' | 'wallHost';
	readonly stream?: 'randomHost' | 'stdinHost' | 'stdoutHost' | 'stderrHost';
	readonly resource?: keyof typeof resourceResults;
	readonly file?: 'readFileHost' | 'writeFileHost';
	readonly process?: 'argumentCountHost' | 'argumentHost' | 'environmentHost' | 'processString';
}

export interface CheckedThread<Node> {
	readonly operations: readonly (
		| { readonly kind: 'bind'; readonly expression: Node; readonly reference: Node; readonly type: CheckedAstType }
		| { readonly kind: 'call'; readonly call: Node }
	)[];
	readonly result: Node;
}

export interface CheckedStage<Node> extends CheckedCall<Node> {
	readonly input?: CheckedAstType;
	readonly packed?: true;
}

export interface CheckedBody<Node> {
	readonly inlinePipelines?: ReadonlySet<object>;
	readonly interpolation?: ReadonlyMap<object, CheckedCall<Node>>;
	readonly projections?: ReadonlyMap<object, { readonly selected: Node; readonly initializers?: readonly Node[] }>;
	readonly literals?: ReadonlyMap<object, readonly string[]>;
	readonly lastUses?: ReadonlyMap<object, readonly object[]>;
	readonly calls: ReadonlyMap<object, CheckedCall<Node>>;
	readonly stages: ReadonlyMap<object, readonly CheckedStage<Node>[]>;
	readonly threads: ReadonlyMap<object, CheckedThread<Node>>;
	readonly types: ReadonlyMap<object, CheckedAstType>;
	readonly numeric: ReadonlyMap<object, NumericOperationFacts<CheckedAstType>>;
	readonly comparisons: ReadonlyMap<object, CheckedComparison>;
	readonly conversions: ReadonlyMap<object, NonNullable<CheckedNumericCall['conversion']>>;
}

export interface CheckedProgram<Context extends AstContext> {
	readonly output?: Context['symbol'];
	readonly main: CheckedBody<AstNode<Context>>;
	readonly entry?: {
		readonly globals: readonly {
			readonly definition: AstNodeMap<Context>['def'];
			readonly initial: boolean;
			readonly once?: boolean;
		}[];
		readonly statements: readonly (readonly AstNode<Context>[])[];
		readonly exports?: readonly { readonly name: string; readonly target: number; readonly node: AstNodeMap<Context>['def'] }[];
		readonly debug: boolean;
		readonly testMode: boolean;
		readonly traceType?: CheckedAstType;
		readonly errorText?: number;
		readonly float64Text?: CheckedCall<AstNode<Context>>;
		readonly sourcePaths?: ReadonlyMap<string, string>;
	};
	readonly instances: readonly {
		readonly signature: {
			readonly node: AstNodeMap<Context>['fn'];
			readonly name?: string;
			readonly parameters: readonly CheckedAstType[];
			readonly ownedParameters?: readonly boolean[];
			readonly resultOwnership?: OwnershipMode;
			readonly result: CheckedAstType;
			readonly input?: CheckedAstType;
			readonly cardinality: 'zero' | 'one' | 'many';
			readonly mayEmitVoid: boolean;
		};
		readonly body: CheckedBody<AstNode<Context>>;
	}[];
	canAssign?(target: CheckedAstType, source: CheckedAstType): boolean;
}

interface AstReferences<Context extends AstContext> {
	node: AstNode<Context>;
	label: AstNodeMap<Context>['label'];
	parameter: AstNodeMap<Context>['parameter'];
}

export type OwnershipMode = 'borrow' | 'var' | 'own';

export type AstShapeMap<Context extends AstContext> = {
	root: RootNodeShape<AstReferences<Context>> & { checked?: CheckedProgram<Context> };
	main: ScopedBlockNodeShape<AstReferences<Context>, Context['scope']>;
	test: ScopedBlockNodeShape<AstReferences<Context>, Context['scope']>;
	type: {
		children:
			| [AstNode<Context>, AstNode<Context>]
			| [AstNode<Context>, AstNode<Context>, AstNode<Context>];
		typeParameters?: AstNodeMap<Context>['parameter'][];
		symbol: Context['symbol'];
	};
	typeident: { symbol: Context['typeSymbol'] };
	done: object;
	break: object;
	ident: IdentifierNodeShape<Context['symbol']> & { standardOutput?: true };
	label: object;
	string: StringNodeShape;
	number: NumberNodeShape;
	literal: LiteralNodeShape<AstReferences<Context>>;
	interp: { children: AstNode<Context>[]; strings: string[] };
	extend: { children: [AstNodeMap<Context>['ident'], AstNodeMap<Context>['fn']] };
	/** A module import statement (destructure or `#importmap` entry) — all
	 * binding happened at parse time; inert for the checker and codegen. */
	import: { children: AstNode<Context>[] };
	loop: object;
	next: NextNodeShape<AstReferences<Context>, Context['function']>;
	comment: object;
	parameter: ParameterNodeShape<AstReferences<Context>, Context['variable']>;
	propdef: ParameterNodeShape<AstReferences<Context>, Context['variable']>;
	def: DefinitionNodeShape<AstReferences<Context>, Context['variable']>;
	external: ExternalNodeShape<AstReferences<Context>, Context['function']>;
	'@': object;
	'=': BinaryNodeShape<AstReferences<Context>>;
	'??': BinaryNodeShape<AstReferences<Context>>;
	'?': ConditionalNodeShape<AstReferences<Context>>;
	'~': UnaryNodeShape<AstReferences<Context>>;
	'!': UnaryNodeShape<AstReferences<Context>>;
	$: object;
	negate: UnaryNodeShape<AstReferences<Context>>;
	fn: FunctionNodeShape<AstReferences<Context>, Context['function']> & {
		objectBacked?: true;
		returnOwnership?: OwnershipMode;
		returnOwnerships?: OwnershipMode[];
		returnRestOwnership?: OwnershipMode;
		returnVariantOwnerships?: OwnershipMode[][];
	};
	'[': BinaryNodeShape<AstReferences<Context>>;
	'(': UnaryNodeShape<AstReferences<Context>>;
	':': BinaryNodeShape<AstReferences<Context>>;
	call: CallNodeShape<AstReferences<Context>> & CheckedNumericCall & {
		/** Fn an inlined error-ctor call belongs to (trace attribution). */
		originFn?: string;
	};
	data: {
		children: AstNode<Context>[];
		/** Error-composed target this literal constructs — codegen lays out
		 * and fills the hidden `__trace` slot. */
		nominal?: Context['resolvedType'];
		/** Fn the construction belongs to (survives template inlining). */
		originFn?: string;
	};
	'.': BinaryNodeShape<AstReferences<Context>>;
	',': { children: AstNode<Context>[] };
	'>>': { children: AstNode<Context>[] };
	'->': { children: [AstNode<Context>, ...AstNodeMap<Context>['call'][]] };
} & Record<
	| '||'
	| '&&'
	| '|'
	| '&'
	| '<:'
	| ':>'
	| '^',
	BinaryNodeShape<AstReferences<Context>>
> & Record<
	'+' | '-' | '*' | '/' | '%',
	BinaryNodeShape<AstReferences<Context>> & { numeric?: NumericOperationFacts<CheckedAstType> }
> & Record<
	'==' | '!=' | '<' | '>' | '<=' | '>=',
	BinaryNodeShape<AstReferences<Context>> & { comparison?: CheckedComparison }
>;

export type AstNodeMap<Context extends AstContext = AstContext> =
	MakeNodeMap<AstShapeMap<Context>>;
export type AstNode<Context extends AstContext = AstContext> =
	AstNodeMap<Context>[keyof AstNodeMap<Context>];

export function astChildNodes<Context extends AstContext>(
	node: AstNode<Context>,
): readonly (AstNode<Context> | undefined)[] {
	switch (node.kind) {
		case 'typeident':
		case 'done':
		case 'break':
		case 'ident':
		case 'label':
		case 'string':
		case 'number':
		case 'literal':
		case 'loop':
		case 'comment':
		case '@':
		case '$':
			return [];
		case 'next':
			return node.children ?? [];
		default:
			return node.children;
	}
}

export function astDispatchArms<Context extends AstContext>(
	node: AstNode<Context>,
	isNamedArm?: (node: AstNodeMap<Context>['ident']) => boolean,
): AstNode<Context>[] | undefined {
	if (node.kind !== '|') return;
	const arms: AstNode<Context>[] = [];
	function collect(arm: AstNode<Context>): boolean {
		if (arm.kind === '|') return collect(arm.children[0]) && collect(arm.children[1]);
		if (arm.kind !== 'fn' && !(arm.kind === 'ident' && isNamedArm?.(arm))) return false;
		arms.push(arm);
		return true;
	}
	return collect(node) ? arms : undefined;
}

export function syntheticNext<Node extends Token<string>, Function>(
	value: Node,
	owner: Function,
): Token<'next'> & NextNodeShape<{ node: Node }, Function> {
	return {
		...value,
		kind: 'next',
		owner,
		implicit: true,
		children: [value],
	};
}

export type ScalarType =
	| { kind: 'type'; family: 'int' | 'uint'; size: 1 | 2 | 4 | 8 }
	| { kind: 'type'; family: 'float'; size: 4 | 8 }
	| { kind: 'type'; family: 'bool'; size: 1 };

export interface NumericOperationFacts<Type> {
	valueType: Type;
	floatType: Type | undefined;
	wide: boolean;
	unsigned: boolean;
	resultType: Type;
	errors: readonly Type[];
	zeroError: Type | undefined;
	overflowError: Type | undefined;
	signedMinimum: bigint;
}

