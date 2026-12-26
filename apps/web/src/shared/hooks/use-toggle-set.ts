import { useState } from "react";

/** A set of ids where each one can be switched on and off, such as open rows. */
export function useToggleSet(): [ids: ReadonlySet<string>, toggle: (id: string) => void] {
  const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (id: string) =>
    setIds((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return [ids, toggle];
}
