/** Where a move waits until the Control Panel has shown it. */
export const RETIRED_MODEL_NOTICES_KEY = "retiredModelNotices";

/** A saved model the app moved because its provider shut it down. */
export interface RetiredModelMove {
  setting: "reasoning" | "transcription";
  fromName: string;
  toName: string;
}

type NoticeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * The notice for one move. Users pay with their own key, so it names both
 * models and says where to choose another.
 */
export function describeRetiredModelMove(move: RetiredModelMove): {
  title: string;
  description: string;
} {
  if (move.setting === "transcription") {
    return {
      title: `Cloud transcription now uses ${move.toName}`,
      description: `OpenAI retired ${move.fromName}, so PrivateTranscribe switched to ${move.toName}. You can choose another model in Dictation.`,
    };
  }
  return {
    title: `AI cleanup now uses ${move.toName}`,
    description: `OpenAI retired ${move.fromName}, so PrivateTranscribe switched to ${move.toName}. You can choose another model in AI Enhancement.`,
  };
}

function readMoves(storage: Pick<Storage, "getItem">): RetiredModelMove[] {
  try {
    const parsed = JSON.parse(storage.getItem(RETIRED_MODEL_NOTICES_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The value to save after adding a move to those not shown yet. */
export function addRetiredModelMove(
  storage: Pick<Storage, "getItem">,
  move: RetiredModelMove
): string {
  return JSON.stringify([...readMoves(storage), move]);
}

/** Hands back every move not shown yet, once. */
export function takeRetiredModelMoves(storage: NoticeStorage): RetiredModelMove[] {
  const moves = readMoves(storage);
  if (storage.getItem(RETIRED_MODEL_NOTICES_KEY) !== null) {
    storage.removeItem(RETIRED_MODEL_NOTICES_KEY);
  }
  return moves.filter(
    (move) =>
      (move?.setting === "reasoning" || move?.setting === "transcription") &&
      typeof move.fromName === "string" &&
      typeof move.toName === "string"
  );
}
