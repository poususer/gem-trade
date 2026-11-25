export function fly(
  event: { seat: number; type: string; cs?: number[]; target?: string },
  seats: HTMLElement | null,
) {
  if (!seats || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const end = seats.children[event.seat]?.getBoundingClientRect();
  if (!end) return;
  const sources =
    event.type === "take"
      ? (event.cs || []).map(
          (c) => document.querySelectorAll(".bank .jewel")[c],
        )
      : ["buy", "reserve"].includes(event.type)
        ? [document.querySelector('[data-card="' + event.target + '"]')]
        : [];
  sources.forEach((source, i) => {
    if (!source) return;
    const from = source.getBoundingClientRect(),
      item = source.cloneNode(true) as HTMLElement;
    item.setAttribute("aria-hidden", "true");
    item.inert = true;
    Object.assign(item.style, {
      position: "fixed",
      pointerEvents: "none",
      left: from.x + "px",
      top: from.y + "px",
      width: from.width + "px",
      height: from.height + "px",
      zIndex: "7",
      margin: "0",
      animation: "none",
    });
    document.body.append(item);
    const dx = end.x + end.width * 0.5 - from.x - from.width * 0.5,
      dy = end.y + end.height * 0.5 - from.y - from.height * 0.5;
    const a = item.animate(
      [
        { transform: "translate(0,0) scale(1)", opacity: 0.95 },
        {
          transform: "translate(" + dx + "px," + dy + "px) scale(.3)",
          opacity: 0,
        },
      ],
      {
        duration: 480,
        delay: i * 45,
        easing: "cubic-bezier(.25,.7,.3,1)",
        fill: "both",
      },
    );
    a.onfinish = () => item.remove();
    a.oncancel = () => item.remove();
  });
}
