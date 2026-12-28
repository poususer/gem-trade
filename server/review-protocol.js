export function reviewRequest(frame) {
  if (!frame || typeof frame !== "object" || Array.isArray(frame) ||
    typeof frame.requestId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(frame.requestId) ||
    typeof frame.gameId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(frame.gameId) ||
    !Number.isSafeInteger(frame.seq) || frame.seq < 0) return null;
  return { requestId: frame.requestId, gameId: frame.gameId, seq: frame.seq };
}

export function reviewIntent(frame) {
  return frame?.type === "review_game" || frame?.type === "cancel_review";
}

export function validReviewFrame(frame) {
  return reviewIntent(frame) && Object.keys(frame).length === 4 && Boolean(reviewRequest(frame));
}

export function matchesReview(r, game) {
  return Boolean(game && r.gameId === game.gameId && r.seq === game.seq);
}
