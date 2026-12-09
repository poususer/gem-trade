let activeContexts = 0;

export function setGemWebglContextActive(active) {
  activeContexts = active ? 1 : 0;
}

export function gemWebglContextCount() {
  return activeContexts;
}
