import { useEffect, useState } from "react";

/** How often a mounted component looks at the clock again. */
const CHECK_MS = 60 * 60 * 1000;

function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Today's date as YYYY-MM-DD in UTC, which re-renders the component when the
 * day changes. Lists that drop a model on its shutdown date read it, so a
 * window left open across the date stops offering the model.
 */
export function useCurrentDay(): string {
  const [day, setDay] = useState(utcDay);
  useEffect(() => {
    const timer = setInterval(() => setDay(utcDay()), CHECK_MS);
    return () => clearInterval(timer);
  }, []);
  return day;
}
