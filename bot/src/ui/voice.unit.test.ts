import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SOURCE = fileURLToPath(new URL('..', import.meta.url));
/** Buttons are the words of whoever presses them. */
const BUTTONS = ['My games', 'Choose my games', "Don't track me", 'Track me again'];
const FIRST_PERSON = /\bI\b|\b(?:me|my|mine|myself)\b/;

/** Every piece of text with a space in it, which leaves out IDs. */
function texts(file: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node)
    ) {
      if (/\s/.test(node.text)) found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(SOURCE + file, 'utf8'), ts.ScriptTarget.Latest));
  return found;
}

describe('what the bot says', () => {
  it('never speaks as a person', () => {
    const files = readdirSync(SOURCE, { recursive: true, encoding: 'utf8' }).filter(
      (f) => f.endsWith('.ts') && !/\.test\.ts$|testUtils|^test[\\/]/.test(f),
    );
    const all = files.flatMap((f) => texts(f).map((text) => ({ file: f, text })));
    expect(all.length).toBeGreaterThan(500);
    expect(all.filter(({ text }) => FIRST_PERSON.test(text) && !BUTTONS.includes(text))).toEqual(
      [],
    );
  });
});
