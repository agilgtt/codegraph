import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { detectLanguage } from '../src/extraction/grammars';

describe('PL/SQL support', () => {
  let tmpDir: string | null = null;

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it('detects PKS and PKB files as plsql', () => {
    expect(detectLanguage('PL/COMUN.PKS')).toBe('plsql');
    expect(detectLanguage('PL/COMUN.PKB')).toBe('plsql');
  });

  it('extracts package spec and body with shared qualified names', () => {
    const spec = `
create or replace package comun is
  function validaremail(p_email varchar2) return number;
  procedure imprime(cadena varchar2);
end comun;`;

    const body = `
create or replace package body comun is
  organismo number := 1;

  function validaremail(p_email varchar2) return number is
  begin
    return utilidades.es_correo(p_email);
  end;

  procedure imprime(cadena varchar2) is
  begin
    dbms_output.put_line(cadena);
  end;
end comun;`;

    const specResult = extractFromSource('PL/COMUN.PKS', spec);
    const bodyResult = extractFromSource('PL/COMUN.PKB', body);

    const packageNode = specResult.nodes.find((n) => n.kind === 'module' && n.name === 'COMUN');
    expect(packageNode).toBeDefined();

    const specMethod = specResult.nodes.find((n) => n.kind === 'method' && n.name === 'VALIDAREMAIL');
    const bodyMethod = bodyResult.nodes.find((n) => n.kind === 'method' && n.name === 'VALIDAREMAIL');
    expect(specMethod?.qualifiedName).toBe('COMUN::VALIDAREMAIL');
    expect(bodyMethod?.qualifiedName).toBe('COMUN::VALIDAREMAIL');

    const globalVar = bodyResult.nodes.find((n) => n.kind === 'variable' && n.name === 'ORGANISMO');
    expect(globalVar?.qualifiedName).toBe('COMUN::ORGANISMO');
  });

  it('indexes uppercase PKS/PKB files, resolves calls, and deprioritizes TEST_*', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-plsql-'));

    const comunSpec = `
create or replace package comun is
  function validaremail(p_email varchar2) return number;
end comun;`;
    const comunBody = `
create or replace package body comun is
  function validaremail(p_email varchar2) return number is
  begin
    return 1;
  end;
end comun;`;
    const testSpec = `
create or replace package test_comun is
  procedure ut_validaremail;
end test_comun;`;
    const testBody = `
create or replace package body test_comun is
  procedure ut_validaremail is
  begin
    test.inicio('TEST_COMUN', 'ut_validaremail');
    comun.validaremail('a@b.com');
  end;
end test_comun;`;

    fs.writeFileSync(path.join(tmpDir, 'COMUN.PKS'), Buffer.from(comunSpec, 'latin1'));
    fs.writeFileSync(path.join(tmpDir, 'COMUN.PKB'), Buffer.from(comunBody, 'latin1'));
    fs.writeFileSync(path.join(tmpDir, 'TEST_COMUN.PKS'), Buffer.from(testSpec, 'latin1'));
    fs.writeFileSync(path.join(tmpDir, 'TEST_COMUN.PKB'), Buffer.from(testBody, 'latin1'));

    const cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const packageResults = cg.searchNodes('COMUN', { limit: 10 });
    expect(packageResults[0]?.node.name).toBe('COMUN');
    expect(packageResults[0]?.node.filePath).toBe('COMUN.PKS');

    const methodNodes = cg.getNodesByKind('method');
    const testMethod = methodNodes.find((n) => n.qualifiedName === 'TEST_COMUN::UT_VALIDAREMAIL' && n.filePath.endsWith('.PKB'));
    const prodMethod = methodNodes.find((n) => n.qualifiedName === 'COMUN::VALIDAREMAIL' && n.filePath.endsWith('.PKB'));
    expect(testMethod).toBeDefined();
    expect(prodMethod).toBeDefined();

    const outgoing = cg.getOutgoingEdges(testMethod!.id);
    expect(outgoing.some((e) => e.kind === 'calls' && e.target === prodMethod!.id)).toBe(true);

    const specDecl = methodNodes.find((n) => n.qualifiedName === 'COMUN::VALIDAREMAIL' && n.filePath.endsWith('.PKS'));
    const declEdges = cg.getOutgoingEdges(specDecl!.id);
    expect(declEdges.some((e) => e.kind === 'references' && e.target === prodMethod!.id)).toBe(true);

    cg.close();
  });

  it('reads Latin-1 comments without failing the index', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-plsql-encoding-'));

    const latin1Body = [
      'create or replace package codigos is',
      '  function nombre return varchar2;',
      'end codigos;',
      '',
      'create or replace package body codigos is',
      '  -- validación con acentos: ñáéíóú',
      '  function nombre return varchar2 is',
      '  begin',
      "    return 'ok';",
      '  end;',
      'end codigos;',
    ].join('\n');

    fs.writeFileSync(path.join(tmpDir, 'CODIGOS.PKB'), Buffer.from(latin1Body, 'latin1'));

    const cg = CodeGraph.initSync(tmpDir);
    const result = await cg.indexAll();
    expect(result.errors.filter((e) => e.severity === 'error')).toHaveLength(0);
    expect(cg.searchNodes('CODIGOS', { limit: 5 })[0]?.node.name).toBe('CODIGOS');
    cg.close();
  });
});
