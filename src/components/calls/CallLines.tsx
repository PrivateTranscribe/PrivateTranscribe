import { useMemo } from "react";
import type { CallLine, SavedCall } from "../../types/electron";
import { formatClock, groupTurns, speakerColor, speakerLabel } from "../../utils/callTranscripts";
import { highlightText } from "../ui/TranscriptionItem";

/** What was said, by whom and when. */
export function CallLines({
  call,
  lines,
  query = "",
}: {
  call: SavedCall;
  lines: CallLine[];
  query?: string;
}) {
  const turns = useMemo(() => groupTurns(lines), [lines]);

  return (
    <ol className="space-y-4">
      {turns.map((turn) => (
        <li key={turn.id} className="grid grid-cols-[7rem_1fr] gap-4">
          <div className="min-w-0 text-right">
            <p
              className={`truncate text-sm font-medium ${speakerColor(turn)}`}
              title={speakerLabel(turn, call)}
            >
              {speakerLabel(turn, call)}
            </p>
            <p className="text-xs text-muted-foreground tabular-nums">
              {formatClock(turn.startMs)}
            </p>
          </div>
          <p className="min-w-0 break-words text-sm leading-relaxed text-foreground select-text">
            {turn.lines.map((line, index) => (
              <span key={line.id}>
                {index > 0 && " "}
                {highlightText(line.text, query)}
              </span>
            ))}
          </p>
        </li>
      ))}
    </ol>
  );
}
