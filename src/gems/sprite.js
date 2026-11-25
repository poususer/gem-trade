export function sprite(url, source) {
  const img = new Image();
  img.src = url;
  img.alt = "";
  const center = (el) => {
    const r = el.getBoundingClientRect();
    return {
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      size: Math.min(r.width, r.height),
    };
  };
  let pose = { ...center(source), angle: 0 },
    frame = 0;
  Object.assign(img.style, {
    position: "fixed",
    pointerEvents: "none",
    objectFit: "contain",
    zIndex: 4,
    aspectRatio: "1",
    left: 0,
    top: 0,
  });
  function draw() {
    img.style.width = pose.size + "px";
    img.style.height = pose.size + "px";
    img.style.transform =
      "translate(" +
      pose.x +
      "px," +
      pose.y +
      "px) translate(-50%,-50%) rotate(" +
      pose.angle +
      "deg)";
  }
  function remove() {
    cancelAnimationFrame(frame);
    img.remove();
  }
  function move(to, done) {
    cancelAnimationFrame(frame);
    if (img.parentNode !== document.body) {
      pose = { ...center(img.parentNode), angle: pose.angle };
      document.body.append(img);
    }
    img.style.maxWidth = "none";
    img.style.position = "fixed";
    img.style.left = "0";
    img.style.top = "0";
    draw();
    const from = { ...pose },
      rest = to.classList.contains("slot") ? 10 : 0,
      reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const started = performance.now();
    const tick = (now) => {
      const t = Math.min(1, Math.max(0, now - started) / (reduced ? 90 : 550)),
        k = t * t * t * (10 + t * (-15 + 6 * t)),
        lift = reduced ? 0 : (4 * t * (1 - t)) ** 3,
        dest = center(to);
      pose = {
        x: from.x + (dest.x - from.x) * k,
        y: from.y + (dest.y - from.y) * k - 38 * lift,
        size: from.size + (dest.size - from.size) * k + 5 * lift,
        angle: from.angle + (rest - from.angle) * k + 9 * lift,
      };
      draw();
      if (t < 1) {
        frame = requestAnimationFrame(tick);
        return;
      }
      if (to.classList.contains("slot")) {
        to.append(img);
        Object.assign(img.style, {
          position: "absolute",
          left: "50%",
          top: "50%",
          width: "auto",
          height: "100%",
          maxWidth: "100%",
          transform: "translate(-50%,-50%) rotate(" + rest + "deg)",
        });
      }
      done?.();
    };
    frame = requestAnimationFrame(tick);
  }
  document.body.append(img);
  draw();
  return { move, remove };
}
