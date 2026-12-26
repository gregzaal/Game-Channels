/**
 * Discord's limits on a payload, checked in tests. discord.js validates each component on
 * its own, so this counts what only the whole can break.
 */

/** A component as `toJSON()` gives it. */
interface Node {
  type: number;
  custom_id?: string;
  content?: string;
  label?: string;
  title?: string;
  description?: string;
  placeholder?: string;
  value?: unknown;
  max_length?: number;
  max_values?: number;
  component?: Node;
  components?: Node[];
  accessory?: Node;
  options?: { label: string; value: string; description?: string }[];
  items?: { label: string; description?: string; components: Node[] }[];
  groups?: { components: Node[] }[];
}

const CHILDREN: Record<number, number[]> = {
  17: [1, 9, 10, 12, 14, 13, 24],
  9: [10],
  1: [2, 3, 5, 6, 7, 8, 25],
  18: [4, 3, 5, 6, 7, 8, 19, 21, 22, 23, 28],
};

export interface Audit {
  components: number;
  characters: number;
  errors: string[];
}

export function audit(payload: object[], { modal = false } = {}): Audit {
  const top = payload as Node[];
  let components = 0;
  let characters = 0;
  const errors: string[] = [];
  const customIds = new Set<string>();
  const need = (ok: boolean, message: string) => {
    if (!ok) errors.push(message);
  };
  const length = (s: string | undefined, max: number, what: string) =>
    need(s === undefined || (s.length > 0 && s.length <= max), `${what} length ${s?.length}`);
  const options = (c: Node, max: number) => {
    const list = c.options ?? [];
    need(list.length >= 1 && list.length <= max, `${list.length} options`);
    need(c.max_values === undefined || c.max_values <= list.length, 'max_values over options');
    need(new Set(list.map((o) => o.value)).size === list.length, 'repeated option value');
    for (const o of list) {
      length(o.label, 100, 'option label');
      length(o.value, 100, 'option value');
      length(o.description, 100, 'option description');
    }
  };

  const walk = (c: Node, parent?: Node) => {
    components++;
    if (parent && CHILDREN[parent.type]) {
      const accessory = parent.type === 9 && c === parent.accessory && [2, 11, 25].includes(c.type);
      need(CHILDREN[parent.type]!.includes(c.type) || accessory, `${c.type} in ${parent.type}`);
    }
    if (!parent) {
      const allowed = modal ? [18, 10] : [1, 9, 10, 12, 13, 14, 17, 24];
      need(allowed.includes(c.type), `${c.type} at top level`);
    }
    if (c.custom_id !== undefined) {
      length(c.custom_id, 100, 'custom_id');
      need(!customIds.has(c.custom_id), `repeated custom_id ${c.custom_id}`);
      customIds.add(c.custom_id);
    }
    length(c.placeholder, c.type === 4 ? 100 : 150, 'placeholder');
    if (c.type === 10) {
      characters += c.content?.length ?? 0;
      need(!!c.content?.length, 'empty text');
    }
    if (c.type === 2 || c.type === 26) length(c.label, 80, 'button label');
    if (c.type === 26) length(c.description, 100, 'item description');
    if (c.type === 4 && typeof c.value === 'string') {
      need(c.value.length <= (c.max_length ?? 4000), 'text value over max_length');
    }
    if (c.type === 18) {
      length(c.label, 45, 'label');
      length(c.description, 100, 'label description');
      walk(c.component!, c);
    }
    if (c.type === 3) options(c, 25);
    if (c.type === 21) {
      options(c, 10);
      need((c.options?.length ?? 0) >= 2, 'radio needs two options');
    }
    if (c.type === 22) options(c, 10);
    if (c.type === 1) {
      const inside = c.components ?? [];
      const selects = inside.filter((x) => x.type !== 2 && x.type !== 25).length;
      need(
        selects ? inside.length === 1 : inside.length >= 1 && inside.length <= 5,
        'action row contents',
      );
    }
    if (c.type === 24) {
      const items = c.items ?? [];
      need(items.length >= 1 && items.length <= 10, 'collapsible items');
      for (const item of items) {
        length(item.label, 100, 'collapsible label');
        length(item.description, 100, 'collapsible description');
        for (const child of item.components) {
          need([1, 9, 10, 12, 13, 14].includes(child.type), `${child.type} in collapsible`);
          walk(child, { type: 0 });
        }
      }
    }
    if (c.type === 25) {
      const items = (c.groups ?? []).flatMap((g) => g.components);
      need(items.length >= 1 && items.length <= 8, 'overflow items');
      for (const item of items) walk(item, c);
    }
    for (const child of c.components ?? []) walk(child, c);
    if (c.accessory) walk(c.accessory, c);
  };

  for (const c of top) walk(c);
  if (modal) need(top.length >= 1 && top.length <= 5, `${top.length} modal rows`);
  else need(components <= 40, `${components} components`);
  need(characters <= 4000, `${characters} characters`);
  return { components, characters, errors };
}
