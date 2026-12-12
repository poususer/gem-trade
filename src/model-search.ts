export type ModelGroup = {
  label?: string;
  options: { value: string; label: string; disabled?: boolean }[];
};

export function filterModelGroups(groups: ModelGroup[], query: string) {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return groups;
  const terms = keyword.split(/\s+/);
  const exact = (label: string) => Number(label.toLowerCase() === keyword);
  return groups.map(group => ({
    ...group,
    options: group.options.filter(option => {
      const text = `${group.label ?? ""} ${option.label}`.toLowerCase();
      return terms.every(term => text.includes(term));
    }).sort((left, right) => exact(right.label) - exact(left.label)),
  })).filter(group => group.options.length);
}
