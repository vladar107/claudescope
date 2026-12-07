import { describe, expect, it } from 'vitest';
import { splitFilterOptions, type FilterOption } from '../src/pages/browse/FilterGroup.js';

const opt = (value: string, count: number): FilterOption => ({ value, label: value, count });
const values = (xs: FilterOption[]) => xs.map((o) => o.value);

const agents = [opt('junie', 3), opt('claude', 412), opt('grok', 5), opt('codex', 230), opt('pi', 88), opt('copilot', 19)];

describe('splitFilterOptions', () => {
  it('shows the largest by count and collapses the rest', () => {
    const { shown, rest } = splitFilterOptions(agents, undefined, 3);
    expect(values(shown)).toEqual(['claude', 'codex', 'pi']);
    expect(values(rest)).toEqual(['copilot', 'grok', 'junie']);
  });

  it('pins a selected value ranked past the cap after the top values', () => {
    const { shown, rest } = splitFilterOptions(agents, 'grok', 3);
    expect(values(shown)).toEqual(['claude', 'codex', 'pi', 'grok']);
    expect(values(rest)).toEqual(['copilot', 'junie']);
  });

  it('keeps a rest of one inline, counted after the pin', () => {
    const five = agents.slice(0, 5); // junie, claude, grok, codex, pi
    expect(splitFilterOptions(five, undefined, 3).rest).toHaveLength(2);
    const { shown, rest } = splitFilterOptions(five, 'junie', 3);
    expect(values(shown)).toEqual(['claude', 'codex', 'pi', 'junie', 'grok']);
    expect(rest).toEqual([]);
  });

  it('pins nothing for a selection that is not an option', () => {
    const { shown, rest } = splitFilterOptions(agents, 'gone', 3);
    expect(values(shown)).toEqual(['claude', 'codex', 'pi']);
    expect(rest).toHaveLength(3);
  });
});
