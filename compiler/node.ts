import {
	astChildNodes,
	type AstNode,
	type AstNodeMap,
	type AstShapeMap,
	type InfixNode as SdkInfixNode,
} from '@cxl/gbc.sdk';

import type {
	ResolvedType,
	Scope,
	Symbol,
	SymbolMap,
	TypeSymbol,
} from './symbol-table.js';

export interface CompilerAstContext {
	symbol: Symbol;
	typeSymbol: TypeSymbol;
	variable: SymbolMap['variable'];
	function: SymbolMap['function'];
	scope: Scope;
	resolvedType: ResolvedType;
}

export type BaseNodeMap = AstShapeMap<CompilerAstContext>;
export type NodeMap = AstNodeMap<CompilerAstContext>;
export type Node = AstNode<CompilerAstContext>;
export type NodeKind = keyof NodeMap;
export type InfixNode = SdkInfixNode<NodeMap>;

export const childNodes = astChildNodes<CompilerAstContext>;
export { syntheticNext } from '@cxl/gbc.sdk';

function hasStageDone(node: Node | undefined): boolean {
	if (!node || node.kind === 'fn') return false;
	return node.kind === 'done' || childNodes(node).some(hasStageDone);
}

export function hasStageCompletion(stage: NodeMap['fn'], valueMode: boolean) {
	return !valueMode && stage.statements?.some(hasStageDone);
}

export function expressionEmitsSequence(node: Node, multiple: (call: NodeMap['call']) => boolean): boolean {
	if (node.kind === 'call') return multiple(node);
	if (node.kind === ',') return node.children.length > 1;
	if (node.kind !== '?') return false;
	const [, yes, no] = node.children;
	return expressionEmitsSequence(yes, multiple) || (!!no && expressionEmitsSequence(no, multiple));
}
