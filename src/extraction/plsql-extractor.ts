import * as path from 'path';
import { Edge, ExtractionError, ExtractionResult, Node, UnresolvedReference } from '../types';
import { generateNodeId } from './tree-sitter-helpers';

type SubprogramKind = 'procedure' | 'function';

type SubprogramMatch = {
  kind: SubprogramKind;
  name: string;
  packageName: string | null;
  signature: string;
  startIndex: number;
  endIndex: number;
  bodyStartIndex: number;
  startLine: number;
  endLine: number;
  bodyText: string;
};

const PLSQL_KEYWORDS = new Set([
  'and', 'as', 'begin', 'body', 'bulk', 'by', 'case', 'close', 'constant',
  'create', 'cursor', 'declare', 'default', 'delete', 'do', 'else', 'elsif',
  'end', 'exception', 'execute', 'exit', 'fetch', 'for', 'forall', 'from',
  'function', 'goto', 'if', 'immediate', 'in', 'insert', 'into', 'is', 'like',
  'loop', 'not', 'null', 'of', 'open', 'or', 'out', 'package', 'pragma',
  'procedure', 'raise', 'record', 'replace', 'return', 'rollback', 'savepoint',
  'select', 'set', 'sql', 'then', 'type', 'update', 'using', 'values', 'when',
  'where', 'while',
]);

const PLSQL_BUILT_IN_CALLS = new Set([
  'abs', 'ascii', 'ceil', 'coalesce', 'count', 'decode', 'greatest', 'instr',
  'least', 'length', 'lower', 'lpad', 'ltrim', 'max', 'min', 'mod', 'nvl',
  'nvl2', 'replace', 'round', 'rpad', 'rtrim', 'sign', 'substr', 'sum',
  'sysdate', 'to_char', 'to_date', 'to_number', 'trim', 'trunc', 'upper',
]);

function stripCommentsPreserveLength(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--.*$/gm, (m) => ' '.repeat(m.length));
}

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberFor(index: number, starts: number[]): number {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (starts[mid]! <= index) low = mid + 1;
    else high = mid - 1;
  }
  return high + 1;
}

function columnFor(index: number, starts: number[]): number {
  const line = lineNumberFor(index, starts);
  return index - starts[line - 1]!;
}

function splitTopLevelParams(raw: string): string[] {
  const params: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      params.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) params.push(tail);
  return params;
}

function extractParamName(param: string): string | null {
  const normalized = param.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  const match = normalized.match(/^("?[\w$#]+"?)/i);
  return match?.[1] ?? null;
}

export class PlSqlExtractor {
  private readonly filePath: string;
  private readonly source: string;
  private readonly sanitized: string;
  private readonly starts: number[];
  private readonly nodes: Node[] = [];
  private readonly edges: Edge[] = [];
  private readonly unresolvedReferences: UnresolvedReference[] = [];
  private readonly errors: ExtractionError[] = [];

  constructor(filePath: string, source: string) {
    this.filePath = filePath;
    this.source = source;
    this.sanitized = stripCommentsPreserveLength(source);
    this.starts = lineStarts(source);
  }

  extract(): ExtractionResult {
    const startTime = Date.now();

    try {
      const fileNode = this.createFileNode();
      const header = this.findPackageHeader();

      if (!header) {
        this.errors.push({
          message: 'PL/SQL extractor only supports CREATE OR REPLACE PACKAGE files in v1',
          filePath: this.filePath,
          severity: 'warning',
          code: 'plsql_unsupported_shape',
        });
        return this.result(startTime);
      }

      const packageName = header.packageName;
      const isBody = header.isBody;
      const packageNode = !isBody ? this.createPackageNode(fileNode.id, packageName, header.headerIndex) : null;

      const subprograms = isBody
        ? this.extractBodySubprograms(packageName, fileNode.id, packageNode?.id ?? null)
        : this.extractSpecSubprograms(packageName, fileNode.id, packageNode?.id ?? null);

      if (isBody) {
        this.extractTopLevelVariables(packageName, fileNode.id, packageNode?.id ?? null, subprograms);
      }
    } catch (error) {
      this.errors.push({
        message: `PL/SQL extraction error: ${error instanceof Error ? error.message : String(error)}`,
        filePath: this.filePath,
        severity: 'error',
        code: 'parse_error',
      });
    }

    return this.result(startTime);
  }

  private result(startTime: number): ExtractionResult {
    return {
      nodes: this.nodes,
      edges: this.edges,
      unresolvedReferences: this.unresolvedReferences,
      errors: this.errors,
      durationMs: Date.now() - startTime,
    };
  }

  private createFileNode(): Node {
    const lines = this.source.split('\n');
    const fileNode: Node = {
      id: `file:${this.filePath}`,
      kind: 'file',
      name: path.basename(this.filePath),
      qualifiedName: this.filePath,
      filePath: this.filePath,
      language: 'plsql',
      startLine: 1,
      endLine: lines.length,
      startColumn: 0,
      endColumn: lines[lines.length - 1]?.length ?? 0,
      updatedAt: Date.now(),
    };
    this.nodes.push(fileNode);
    return fileNode;
  }

  private findPackageHeader(): { packageName: string; isBody: boolean; headerIndex: number } | null {
    const match = /\bcreate\s+or\s+replace\s+package\s+(body\s+)?("?[\w$#]+"?)/i.exec(this.sanitized);
    if (!match || match.index === undefined) return null;
    return {
      packageName: match[2]!.replace(/"/g, '').toUpperCase(),
      isBody: !!match[1],
      headerIndex: match.index,
    };
  }

  private createPackageNode(fileNodeId: string, packageName: string, index: number): Node {
    const line = lineNumberFor(index, this.starts);
    const node: Node = {
      id: generateNodeId(this.filePath, 'module', packageName, line),
      kind: 'module',
      name: packageName,
      qualifiedName: packageName,
      filePath: this.filePath,
      language: 'plsql',
      startLine: line,
      endLine: this.source.split('\n').length,
      startColumn: columnFor(index, this.starts),
      endColumn: 0,
      updatedAt: Date.now(),
    };
    this.nodes.push(node);
    this.edges.push({ source: fileNodeId, target: node.id, kind: 'contains' });
    return node;
  }

  private extractSpecSubprograms(packageName: string, fileNodeId: string, packageNodeId: string | null): SubprogramMatch[] {
    const regex = /\b(procedure|function)\s+("?[\w$#]+"?)\s*(\([\s\S]*?\))?\s*(return\s+[\s\S]*?)?\s*;/gi;
    const matches: SubprogramMatch[] = [];
    let match: RegExpExecArray | null;

    while ((match = regex.exec(this.sanitized)) !== null) {
      const name = match[2]!.replace(/"/g, '').toUpperCase();
      const startIndex = match.index;
      const endIndex = regex.lastIndex;
      const startLine = lineNumberFor(startIndex, this.starts);
      const endLine = lineNumberFor(endIndex, this.starts);
      const signature = this.source.slice(startIndex, endIndex).trim().replace(/\s+/g, ' ');
      const node = this.createSubprogramNode({
        containerId: packageNodeId ?? fileNodeId,
        fileNodeId,
        packageName,
        kind: match[1]!.toLowerCase() as SubprogramKind,
        methodName: name,
        startIndex,
        endIndex,
        startLine,
        endLine,
        signature,
        isImplementation: false,
      });
      if (node && match[3]) {
        this.createParameterNodes(node.id, match[3], startLine);
      }
      matches.push({
        kind: match[1]!.toLowerCase() as SubprogramKind,
        name,
        packageName,
        signature,
        startIndex,
        endIndex,
        bodyStartIndex: endIndex,
        startLine,
        endLine,
        bodyText: '',
      });
    }

    return matches;
  }

  private extractBodySubprograms(packageName: string, fileNodeId: string, packageNodeId: string | null): SubprogramMatch[] {
    const headerRegex = /\b(procedure|function)\s+((?:"?[\w$#]+"?\.)?"?[\w$#]+"?)\s*(\([\s\S]*?\))?\s*(return\s+[\s\S]*?)?\b(is|as)\b/gi;
    const headerMatches: Array<{
      kind: SubprogramKind;
      methodName: string;
      startIndex: number;
      bodyStartIndex: number;
      signature: string;
      params: string | undefined;
    }> = [];
    let match: RegExpExecArray | null;

    while ((match = headerRegex.exec(this.sanitized)) !== null) {
      const rawName = match[2]!.replace(/"/g, '');
      const methodName = rawName.includes('.')
        ? rawName.split('.').pop()!.toUpperCase()
        : rawName.toUpperCase();
      const bodyStartIndex = headerRegex.lastIndex;
      const nextChars = this.sanitized.slice(bodyStartIndex, bodyStartIndex + 400);
      if (/^\s*;/.test(nextChars)) continue;

      headerMatches.push({
        kind: match[1]!.toLowerCase() as SubprogramKind,
        methodName,
        startIndex: match.index,
        bodyStartIndex,
        signature: this.source.slice(match.index, bodyStartIndex).trim().replace(/\s+/g, ' '),
        params: match[3],
      });
    }

    const packageEndMatch = /\bend\s+("?[\w$#]+"?)?\s*;\s*$/i.exec(this.sanitized);
    const packageEndIndex = packageEndMatch?.index ?? this.sanitized.length;
    const subprograms: SubprogramMatch[] = [];

    for (let i = 0; i < headerMatches.length; i++) {
      const current = headerMatches[i]!;
      const next = headerMatches[i + 1];
      const endIndex = next ? next.startIndex : packageEndIndex;
      const startLine = lineNumberFor(current.startIndex, this.starts);
      const endLine = lineNumberFor(endIndex, this.starts);
      const bodyText = this.source.slice(current.bodyStartIndex, endIndex);

      const node = this.createSubprogramNode({
        containerId: packageNodeId ?? fileNodeId,
        fileNodeId,
        packageName,
        kind: current.kind,
        methodName: current.methodName,
        startIndex: current.startIndex,
        endIndex,
        startLine,
        endLine,
        signature: current.signature,
        isImplementation: true,
      });

      if (node) {
        if (current.params) this.createParameterNodes(node.id, current.params, startLine);
        this.createSpecBodyReference(node.id, packageName, current.methodName, 'plsql:decl');
        this.extractCalls(node.id, bodyText, current.bodyStartIndex);
      }

      subprograms.push({
        kind: current.kind,
        name: current.methodName,
        packageName,
        signature: current.signature,
        startIndex: current.startIndex,
        endIndex,
        bodyStartIndex: current.bodyStartIndex,
        startLine,
        endLine,
        bodyText,
      });
    }

    return subprograms;
  }

  private extractTopLevelVariables(
    packageName: string,
    fileNodeId: string,
    packageNodeId: string | null,
    bodySubprograms: SubprogramMatch[]
  ): void {
    const header = this.findPackageHeader();
    if (!header) return;
    const firstImplStart = bodySubprograms[0]?.startIndex ?? this.sanitized.length;
    const scopeStart = header.headerIndex;
    const section = this.source.slice(scopeStart, firstImplStart);
    const sectionOffset = scopeStart;
    const regex = /^\s*("?[\w$#]+"?)\s+((?:constant\s+)?[^\n;]+?)\s*;/gim;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(section)) !== null) {
      const rawLine = match[0].trim();
      const lowerLine = rawLine.toLowerCase();
      if (
        lowerLine.startsWith('create ') ||
        lowerLine.startsWith('procedure ') ||
        lowerLine.startsWith('function ') ||
        lowerLine.startsWith('pragma ') ||
        lowerLine.startsWith('type ') ||
        lowerLine.startsWith('subtype ')
      ) {
        continue;
      }

      const name = match[1]!.replace(/"/g, '').toUpperCase();
      const kind = /\bconstant\b/i.test(match[2]!) ? 'constant' : 'variable';
      const absoluteIndex = sectionOffset + match.index;
      const line = lineNumberFor(absoluteIndex, this.starts);
      const node: Node = {
        id: generateNodeId(this.filePath, kind, `${packageName}.${name}`, line),
        kind,
        name,
        qualifiedName: `${packageName}::${name}`,
        filePath: this.filePath,
        language: 'plsql',
        startLine: line,
        endLine: lineNumberFor(absoluteIndex + rawLine.length, this.starts),
        startColumn: columnFor(absoluteIndex, this.starts),
        endColumn: columnFor(absoluteIndex + rawLine.length, this.starts),
        signature: rawLine.replace(/\s+/g, ' '),
        updatedAt: Date.now(),
      };
      this.nodes.push(node);
      this.edges.push({ source: packageNodeId ?? fileNodeId, target: node.id, kind: 'contains' });
    }
  }

  private createSubprogramNode(args: {
    containerId: string;
    fileNodeId: string;
    packageName: string;
    kind: SubprogramKind;
    methodName: string;
    startIndex: number;
    endIndex: number;
    startLine: number;
    endLine: number;
    signature: string;
    isImplementation: boolean;
  }): Node | null {
    const node: Node = {
      id: generateNodeId(this.filePath, 'method', `${args.packageName}.${args.methodName}`, args.startLine),
      kind: 'method',
      name: args.methodName,
      qualifiedName: `${args.packageName}::${args.methodName}`,
      filePath: this.filePath,
      language: 'plsql',
      startLine: args.startLine,
      endLine: args.endLine,
      startColumn: columnFor(args.startIndex, this.starts),
      endColumn: columnFor(Math.max(args.startIndex, args.endIndex - 1), this.starts),
      signature: args.signature,
      isExported: !args.isImplementation || path.extname(this.filePath).toLowerCase() === '.pkb',
      updatedAt: Date.now(),
    };
    this.nodes.push(node);
    this.edges.push({ source: args.containerId, target: node.id, kind: 'contains' });

    if (!args.isImplementation) {
      this.createSpecBodyReference(node.id, args.packageName, args.methodName, 'plsql:impl');
    }

    return node;
  }

  private createSpecBodyReference(fromNodeId: string, packageName: string, methodName: string, prefix: 'plsql:impl' | 'plsql:decl'): void {
    this.unresolvedReferences.push({
      fromNodeId,
      referenceName: `${prefix}:${packageName}::${methodName}`,
      referenceKind: 'references',
      line: this.nodes.find((n) => n.id === fromNodeId)?.startLine ?? 1,
      column: 0,
      filePath: this.filePath,
      language: 'plsql',
    });
  }

  private createParameterNodes(methodNodeId: string, rawParams: string, startLine: number): void {
    const params = splitTopLevelParams(rawParams.slice(1, -1));
    for (const param of params) {
      const name = extractParamName(param);
      if (!name) continue;
      const upper = name.replace(/"/g, '').toUpperCase();
      const node: Node = {
        id: generateNodeId(this.filePath, 'parameter', `${methodNodeId}:${upper}`, startLine),
        kind: 'parameter',
        name: upper,
        qualifiedName: `${methodNodeId}::${upper}`,
        filePath: this.filePath,
        language: 'plsql',
        startLine,
        endLine: startLine,
        startColumn: 0,
        endColumn: 0,
        signature: param.replace(/\s+/g, ' ').trim(),
        updatedAt: Date.now(),
      };
      this.nodes.push(node);
      this.edges.push({ source: methodNodeId, target: node.id, kind: 'contains' });
    }
  }

  private extractCalls(fromNodeId: string, bodyText: string, bodyStartIndex: number): void {
    const sanitizedBody = stripCommentsPreserveLength(bodyText);
    const regex = /\b((?:"?[\w$#]+"?\.)?"?[\w$#]+"?)\s*\(/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(sanitizedBody)) !== null) {
      const rawCall = match[1]!.replace(/"/g, '');
      const normalized = rawCall.toUpperCase();
      const bareName = normalized.includes('.') ? normalized.split('.').pop()! : normalized;
      if (PLSQL_KEYWORDS.has(bareName.toLowerCase())) continue;
      if (PLSQL_BUILT_IN_CALLS.has(bareName.toLowerCase())) continue;
      if (normalized === 'SELECT' || normalized === 'VALUES') continue;

      const absoluteIndex = bodyStartIndex + match.index;
      this.unresolvedReferences.push({
        fromNodeId,
        referenceName: normalized,
        referenceKind: 'calls',
        line: lineNumberFor(absoluteIndex, this.starts),
        column: columnFor(absoluteIndex, this.starts),
        filePath: this.filePath,
        language: 'plsql',
      });
    }
  }
}
