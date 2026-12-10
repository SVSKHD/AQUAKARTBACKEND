// Topic mix for blog automation: what share of the daily blogs goes to
// each product focus (settings.topicMix). Default 70 % water softeners, sand
// filters and iron filters, 30 % RO purifiers. With three slots a day that
// is morning softeners/filters, afternoon RO, evening softeners/filters.
//
// - Slot jobs get a fixed focus from their slot's position (the same slots
//   always get the same focus, spread evenly through the day).
// - Spare (buffer) posts take the focus furthest below its share among the
//   topics used in the last 30 days.
// - Older topics saved without a focus are matched by their keywords.

export const RECENT_DAYS = 30;

const activeGroups = (mix) =>
  mix?.enabled === true
    ? (mix.groups || []).filter((g) => Number(g.weight) > 0)
    : [];

// Whole counts per group for n posts (largest remainder).
export const allocate = (weights, n) => {
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (!total || n <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (w / total) * n);
  const counts = exact.map(Math.floor);
  let left = n - counts.reduce((sum, c) => sum + c, 0);
  const order = exact
    .map((value, index) => ({ index, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    counts[index] += 1;
    left -= 1;
  }
  return counts;
};

// Group index for each of n positions: the counts from allocate(), spread
// evenly (smooth weighted round robin), e.g. 2:1 → [0, 1, 0].
export const sequence = (counts) => {
  const total = counts.reduce((sum, c) => sum + c, 0);
  const current = counts.map(() => 0);
  const out = [];
  for (let step = 0; step < total; step += 1) {
    let best = -1;
    counts.forEach((count, index) => {
      if (!count) return;
      current[index] += count;
      if (best < 0 || current[index] > current[best]) best = index;
    });
    current[best] -= total;
    out.push(best);
  }
  return out;
};

// The focus group for a slot (null: no mix, or an unknown slot).
export const slotFocus = (settings, slotName) => {
  const groups = activeGroups(settings?.topicMix);
  const slots = settings?.slots || [];
  const position = slots.findIndex((s) => s.name === slotName);
  if (!groups.length || position < 0) return null;
  const order = sequence(
    allocate(
      groups.map((g) => Number(g.weight)),
      slots.length,
    ),
  );
  return groups[order[position]] || null;
};

// Every slot with its focus, for the CRM preview and notes.
export const slotPlan = (settings) =>
  (settings?.slots || []).map((slot) => ({
    slot: slot.name,
    focus: slotFocus(settings, slot.name)?.id || null,
  }));

const textOf = (topic) =>
  [topic?.title, topic?.keyword, topic?.cluster].filter(Boolean).join(" ");

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whole words, case-insensitive ("ro" matches "RO purifier", not
// "pressure"); same rule as the repo's database filter.
export const matchesGroup = (group, topic) => {
  const text = textOf(topic);
  return (group.keywords || []).some((word) => {
    const w = String(word).trim();
    return w && new RegExp(`\\b${escapeRegex(w)}\\b`, "i").test(text);
  });
};

// A topic's focus: saved, else the first group whose keywords it mentions.
export const focusOf = (topic, groups) => {
  if (topic?.focus && groups.some((g) => g.id === topic.focus))
    return topic.focus;
  return groups.find((g) => matchesGroup(g, topic))?.id || null;
};

// Focus for a spare post: the group furthest below its share of recently
// used topics (ties: the bigger share first).
export const deficitFocus = (settings, recentTopics) => {
  const groups = activeGroups(settings?.topicMix);
  if (!groups.length) return null;
  const total = groups.reduce((sum, g) => sum + Number(g.weight), 0);
  const counts = new Map(groups.map((g) => [g.id, 0]));
  let counted = 0;
  for (const topic of recentTopics || []) {
    const id = focusOf(topic, groups);
    if (!id) continue;
    counts.set(id, counts.get(id) + 1);
    counted += 1;
  }
  let best = null;
  let bestGap = -Infinity;
  for (const group of groups) {
    const target = Number(group.weight) / total;
    const actual = counted ? counts.get(group.id) / counted : 0;
    const gap = target - actual;
    if (gap > bestGap + 1e-9) {
      best = group;
      bestGap = gap;
    }
  }
  return best;
};

// The slot name a job is for ("2026-12-11:morning" → "morning").
export const jobSlot = (job) =>
  job?.slot || String(job?.key || "").split(":")[1] || null;

// Focus for a blog job: slot jobs by slot, spares by deficit.
export const focusForJob = async (job, settings, repo) => {
  if (!activeGroups(settings?.topicMix).length) return null;
  const fromSlot = slotFocus(settings, jobSlot(job));
  if (fromSlot) return fromSlot;
  const recent = repo.recentTopics ? await repo.recentTopics(RECENT_DAYS) : [];
  return deficitFocus(settings, recent);
};
