/**
 * What a stack's compose file asks for and does not get, and what an
 * installation administrator has allowed the stack. An administrator can allow
 * or take back either right here.
 */
import type { StackGrants } from "@otterdeploy/api/stack/compose/grants";

import { Alert02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useTranslation } from "react-i18next";

import { Popover, PopoverContent, PopoverTrigger } from "@/shared/components/ui/popover";

const TEXT_BUTTON =
  "rounded-sm font-medium underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50";

export interface StackAccess {
  held: StackGrants;
  /** What the file asks for beyond that. */
  missing: StackGrants;
  /** Absent for anyone who is not an installation administrator. */
  change?: { run: (next: StackGrants) => void; pending: boolean };
}

/** `NET_ADMIN, Docker socket` */
function useGrantNames() {
  const { t } = useTranslation();
  return ({ dockerSocket, capabilities }: StackGrants) =>
    [...capabilities, ...(dockerSocket ? [t("resources.composeFile.dockerSocket")] : [])].join(
      ", ",
    );
}

export function StackFileNotices({
  warnings,
  access,
}: {
  warnings: readonly string[];
  access?: StackAccess;
}) {
  return (
    <>
      <Ignored warnings={warnings} />
      {access ? <Access {...access} /> : null}
    </>
  );
}

/** What the file asks for in vain. Stays after saving: it is still true. */
function Ignored({ warnings }: { warnings: readonly string[] }) {
  const { t } = useTranslation();
  const [first] = warnings;
  if (first === undefined) return null;
  const others = warnings.length - 1;
  return (
    <div className="flex items-start gap-1.5 text-warning">
      <HugeiconsIcon
        icon={Alert02Icon}
        strokeWidth={2}
        aria-hidden
        className="mt-0.5 size-3.5 shrink-0"
      />
      <p className="min-w-0 break-words">
        {first}
        {others === 0 ? null : (
          <>
            {" "}
            <Popover>
              <PopoverTrigger className={TEXT_BUTTON}>
                {t("resources.composeFile.moreWarnings", { count: others })}
              </PopoverTrigger>
              <PopoverContent align="start" className="max-h-80 w-96 overflow-y-auto">
                <ul className="flex flex-col gap-2 text-[12px] break-words">
                  {warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </PopoverContent>
            </Popover>
          </>
        )}
      </p>
    </div>
  );
}

function Access({ held, missing, change }: StackAccess) {
  const { t } = useTranslation();
  const nameOf = useGrantNames();
  const [has, lacks] = [nameOf(held), nameOf(missing)];
  return (
    <>
      {has ? (
        <p className="min-w-0 break-words text-muted-foreground">
          {t("resources.composeFile.allowed", { names: has })}{" "}
          {change ? (
            <button
              type="button"
              className={TEXT_BUTTON}
              disabled={change.pending}
              onClick={() => change.run({ dockerSocket: false, capabilities: [] })}
            >
              {t("resources.composeFile.takeBack")}
            </button>
          ) : null}
        </p>
      ) : null}
      {lacks && change ? (
        <button
          type="button"
          className={`self-start text-left ${TEXT_BUTTON}`}
          disabled={change.pending}
          onClick={() =>
            change.run({
              dockerSocket: held.dockerSocket || missing.dockerSocket,
              capabilities: [...held.capabilities, ...missing.capabilities],
            })
          }
        >
          {t("resources.composeFile.allow", { names: lacks })}
        </button>
      ) : null}
    </>
  );
}
