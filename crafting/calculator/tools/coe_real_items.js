// Crafts the items of tests/real_items.txt in Craft of Exile's own emulator, step by step.
// Paste coe_emulator.js, then this, into the console of https://www.craftofexile.com/?game=poe2, then
//   await craftRealItems(['listing|kind|item level|steps', ...])     gives the last field of each line.
// The step letters are explained at the top of tests/real_items.py. Reload the page when done.
window.craftRealItems = async function (items) {
  const emulator = coeEmulator(), GRADE = {n: 'normal', g: 'greater', p: 'perfect'}, results = {};
  const ESSENCE = {e: 'poe2_lesser_essence', se: 'poe2_essence', r: 'poe2_greater_essence', a: 'poe2_alloy', p: 'poe2_perfect_essence'};
  const side = m => poecd.modifiers.seq[poecd.modifiers.ind[m.split(':')[0]]].affix, omen = m => side(m) == 'prefix' ? 'sinistral' : 'dextral';
  const orb = (name, grade, omens = '') => ['currency', name, grade, omens, ''];

  function* steps(route) {
    let item = [];
    for (const token of route.split(' ')) {
      const kind = token[0], grade = GRADE[token[1]], [mod, gone] = token.slice(2).split('/');
      if (kind == 't') { yield ['normal', item, orb('transmute', grade)]; item = [mod]; }
      if (kind == 'u') { yield ['magic', item, orb('augmentation', grade)]; item = [...item, mod]; }
      if (kind == 'r') { yield ['magic', item, orb('regal', grade)]; item = [...item, mod]; }
      if (kind == 'x') { yield ['rare', item, orb('exalted', grade, omen(mod) + '_exaltation')]; item = [...item, mod]; }
      if (kind == 'k') { yield ['rare', item, orb('exalted', grade, omen(mod) + '_exaltation')]; item = [...item, mod + 'f']; }
      if (kind == 'c') { yield ['rare', [...item, gone], orb('chaos', grade, omen(mod) + '_erasure')]; item = [...item, mod]; }
      if (kind == 'f') { yield ['rare', item, orb('fracturing', '')]; item = item.map(m => m == token.slice(1) ? m + 'f' : m); }
      if (kind == 'a') { yield ['rare', item, orb('annul', 'normal', omen(token.slice(1)) + '_annulment')]; item = item.filter(m => m != token.slice(1)); }
      if (kind == 'e' || kind == 'E' || kind == 'd') {
        const [first, second, mods] = token.slice(1).split('.'), [added, removed] = mods.split('/');
        if (kind == 'e') { yield ['magic', item, [ESSENCE[second], first, '', '', '']]; item = [...item, added]; }
        if (kind == 'E') {
          if (!item.includes(removed)) item = [...item, removed];
          yield ['rare', item, [ESSENCE[second], first, '', omen(added) + '_crystallisation', '']];
          item = [...item.filter(m => m != removed), added.startsWith('7028:') ? added + 'f' : added];  // the Breach mod is fractured in the game
        }
        if (kind == 'd') {
          yield ['rare', item, ['poe2_desecration', 'ancient_ribs', '', omen(added) + '_necromancy', '']];
          yield ['rare', item, ['reveal', side(added), first, second, '']];
        }
      }
    }
  }
  async function digest(base, level, step, fixed) {
    let odds;
    try { odds = emulator.odds(base, level, ...step, fixed); } catch (e) { return ['crash', '']; }
    const lines = [...odds].map(([result, [n, d]]) => result + '=' + n + '/' + d).sort();
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(lines.join('\n')));
    return [lines.length, [...new Uint8Array(hash)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('')];
  }
  const HYSTERIA_CRIT = '5075', GLOVES = [33, 34, 35, 36, 37, 38], missing = poecd.tiers[HYSTERIA_CRIT];
  const withValues = {...missing, ...Object.fromEntries(GLOVES.map(b => [b, [{ilvl: '45', weighting: '0', nvalues: '[[25,29]]', tord: 0, alias: null}]]))};
  for (const line of items) {
    const [listing, kind, level, route] = line.split('|'), base = emulator.kinds.find(k => k.name == kind), fields = [];
    for (const step of steps(route)) {
      const plain = await digest(base, +level, step, false);
      if (kind.startsWith('Gloves')) poecd.tiers[HYSTERIA_CRIT] = withValues;
      const corrected = await digest(base, +level, step, step[2][0] == 'reveal' && step[2][3] != '');
      poecd.tiers[HYSTERIA_CRIT] = missing;
      fields.push((plain + '' == corrected + '' ? plain : [...plain, ...corrected]).join(','));
      await new Promise(r => setTimeout(r, 5));
    }
    results[listing] = fields.join(' ');
  }
  return results;
};
