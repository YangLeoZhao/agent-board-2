// Works out both crafts end to end from Craft of Exile's odds alone: every step below asks its emulator.
// Paste after coe_emulator.js, then: await coeCrafts()
window.coeCrafts = async function () {
  const em = coeEmulator(), kind = name => em.kinds.find(k => k.name == name), num = ([n, d]) => Number(n * 10n ** 18n / d) / 1e18;
  const WORTH = {5074: {5: 2.94, 3: 1.06}, 5057: {1: 1.57}, 5036: {6: 1.6, 4: 1.29}, 5040: {4: 1.45, 2: 1.17}, 5869: {0: 1.39}, 5075: {3: 1.2}, 5033: {6: 1.16}, 5760: {0: 1.1}, 5762: {0: 1.1},
                 5764: {0: 1.1}, 5761: {0: 1.05}, 5763: {0: 1.05}, 5765: {0: 1.05}};  // data/assumptions.json
  const mod = t => { const [, id, tier, flags] = /^(\?\w+|\d+)(?::(\d+))?([fd]*)$/.exec(t); return {id, tier: +tier || 0, flags}; };
  const side = id => id[0] == '?' ? id.slice(1) : poecd.modifiers.seq[poecd.modifiers.ind[id]].affix;
  const floor = (steps, tier) => Math.max(0, ...steps.filter(x => tier >= x)), has = (item, id) => item.map(mod).find(m => m.id == id), count = (item, s) => item.filter(t => side(mod(t).id) == s).length;
  const reveal = (options, value, below) => {  // best of three; look again (Abyssal Echoes) when it is worth less than "below"
    const best = {};
    for (const [k, p] of options) { const o = k.split('/').reduce((a, b) => value(mod(b)) > value(mod(a)) ? b : a); best[o] = (best[o] || 0) + num(p); }
    const miss = Object.entries(best).reduce((s, [o, p]) => s + (value(mod(o)) < below ? p : 0), 0);
    return Object.entries(best).map(([o, p]) => [o, p * miss + (value(mod(o)) < below ? 0 : p)]);
  };
  const FLAT = ['5045', '5046', '5047', '5048'], top = m => FLAT.includes(m.id) && m.tier >= 7 ? 1 : 0;
  const worth = m => Math.max(1, ...Object.entries(WORTH[m.id] || {}).filter(([t]) => m.tier >= +t).map(([, w]) => w));
  const cur = (a, g, omens = '', cat = '', only = '') => ['currency', a, g, omens, cat, only];

  const gloves = {kind: kind('Gloves (STR/DEX)'), ilvl: 82, start: ['5072:1f', '5042:0'],
    plain: m => [[FLAT.includes(m.id) ? floor([7], m.tier) : m.id == '5074' ? floor([4], m.tier) : m.id == '5042' ? floor([6], m.tier) : m.id == '5072' ? m.tier : 0, 1]],
    plan(item) {
      const crit = has(item, '5074'), hidden = item.map(mod).find(m => m.flags.includes('d'));
      if (!crit || crit.tier < 4) return ['Chaos for crit chance 30+', cur('chaos', 'normal')];
      if (!has(item, '5038')) return ['Hysteria', {'5072:1f,5074:4,5038:0': 1}];  // the site has no data for its crit damage; strength stands in
      if (item.some(t => t[0] == '?')) return ['reveal', ['reveal', 'prefix', '40', ''], o => reveal(o, top, 1)];
      if (!count(item, 'prefix')) return ['Double Perfect Exalt', cur('exalted', 'perfect', 'greater_exaltation')];
      if (!hidden) return ['Desecrate', ['poe2_desecration', 'ancient_ribs', '', '', '']];
      return top(hidden) ? null : ['Clear a miss', cur('annul', 'normal', 'light')];
    },
    grade(item) {
      const f = item.map(mod).filter(m => FLAT.includes(m.id)), t = f.filter(top).length, l = f.length - t, life = has(item, '5042');
      return t > 1 ? t + ' top flats' : l ? '1 top flat, ' + (l == 2 ? 'two lower flats' : 'one lower flat') : life && life.tier >= 6 ? '1 top flat, life 100+' : '1 top flat, nothing useful';
    }};
  const amulet = {kind: kind('Amulet'), ilvl: 81, start: ['5072:2f', '5043:0'],
    plain: m => m.id == '5072' ? [[m.tier, 1]] : m.id == '5076' ? (m.tier == 2 ? [[3, 0.6], [0, 0.4]] : [[floor([3], m.tier), 1]]) : [[floor([...Object.keys(WORTH[m.id] || {}).map(Number), ...(m.id == '5042' ? [7] : [])], m.tier), 1]],
    plan(item) {
      const spirit = has(item, '5076'), life = has(item, '5042'), suffixes = count(item, 'suffix');
      if (!has(item, '7028')) return suffixes == 1 ? ['Exalt a throwaway suffix', cur('exalted', 'normal', 'dextral_exaltation')] : ['Essence of the Breach', ['poe2_perfect_essence', '4081', '', 'dextral_crystallisation', '']];
      if (!spirit || spirit.tier < 3) return item.every(t => t.endsWith('f')) ? ['Exalt a mod to reroll', cur('exalted', 'normal')] : ['Chaos for spirit 40+', cur('chaos', 'normal')];
      if (count(item, 'prefix') < 3) return ['Slam life', cur('exalted', 'perfect', '', 'Flesh', 'prefix')];
      if (!life || life.tier < 7) return ['Annul a missed slam', cur('annul', 'normal')];
      if (item.some(t => t[0] == '?')) return ['reveal', ['reveal', 'suffix', '40', '40', ''], o => reveal(o, worth, 1.3)];
      return suffixes == 1 ? ['Greater Exalt a suffix', cur('exalted', 'greater')] : suffixes == 2 ? ['Desecrate, then 34 Reaver Catalysts', ['poe2_desecration', 'ancient_ribs', '', '', '']] : null;
    },
    grade(item) { const w = item.map(mod).filter(m => side(m.id) == 'suffix').reduce((p, m) => p * worth(m), 1); return w >= 1.8 ? 'both suffixes add value' : w >= 1.3 ? 'one good suffix' : 'weak suffixes'; }};

  const report = {};
  for (const [name, c] of Object.entries({gloves, amulet})) {
    const steps = new Map(), todo = [c.start], text = i => [...i].sort().join(',');
    while (todo.length) {
      const item = todo.pop(), key = text(item);
      if (steps.has(key)) continue;
      const step = c.plan(item);
      if (!step) { steps.set(key, null); continue; }
      let results;
      if (!Array.isArray(step[1])) results = Object.entries(step[1]);
      else {
        const isReveal = step[1][0] == 'reveal', input = isReveal ? item.filter(t => t[0] != '?') : item;
        const out = em.odds(c.kind, c.ilvl, 'rare', input, step[1], isReveal);
        results = isReveal ? step[2](out).map(([o, p]) => [[...input, o + 'd'].join(','), p]) : [...out].map(([k, p]) => [k, num(p)]);
      }
      const merged = new Map();
      for (const [k, p] of results) {
        let list = [[[], p]];
        for (const t of k.split(',')) {
          const m = mod(t), flags = m.id == '7028' ? 'f' : m.flags;  // Leo's rule: the Breach mod is fractured
          list = list.flatMap(([l, q]) => m.id[0] == '?' ? [[[...l, t], q]] : c.plain(m).map(([tier, r]) => [[...l, m.id + ':' + tier + flags], q * r]));
        }
        for (const [l, q] of list) { const x = text(l); merged.set(x, (merged.get(x) || 0) + q); }
      }
      steps.set(key, [step[0], merged]);
      for (const k of merged.keys()) if (!steps.has(k)) todo.push(k.split(','));
      window.CRAFT_STATUS = name + ' ' + steps.size;
      await new Promise(r => setTimeout(r));
    }
    let now = new Map([[text(c.start), 1]]);
    const clicks = {}, grades = {};
    while (now.size) {  // walk the odds forward until nothing is left
      const next = new Map();
      for (const [k, p] of now) {
        const step = steps.get(k);
        if (!step) { const g = c.grade(k.split(',')); grades[g] = (grades[g] || 0) + p; continue; }
        clicks[step[0]] = (clicks[step[0]] || 0) + p;
        for (const [r, q] of step[1]) if (p * q > 1e-18) next.set(r, (next.get(r) || 0) + p * q);
      }
      now = next;
    }
    report[name] = {items: steps.size, clicks, grades};
  }
  return report;
};
