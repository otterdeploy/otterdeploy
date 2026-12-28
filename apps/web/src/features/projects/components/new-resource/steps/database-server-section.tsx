/**
 * Which machine a new database lives on, shown before it is created.
 *
 * A database is always pinned: its volume is on the machine it first starts
 * on. So unlike a service or a stack there is no "any server" here, and the
 * control plane is preselected because that is where the create puts a database
 * nobody placed (packages/api/src/lib/database-home.ts).
 *
 * Hidden when there is nothing to choose: plain Docker, one server, or a
 * database going inside a shared server, which has no machine of its own.
 *
 * The value is the server NAME, not its id: it is staged into the manifest.
 */
import { useLiveQuery } from "@tanstack/react-db";
import { useSelector } from "@tanstack/react-form";

import { serverCollection } from "@/features/servers/data/server";
import { useIsSwarm } from "@/features/servers/data/swarm";
import { Card, CardContent } from "@/shared/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/shared/components/ui/select";

import { databaseServerOptions, selectedDatabaseServer } from "../database-servers";
import { useFormContext } from "../form-context";
import { SectionHeader } from "../form-primitives";

/** The servers a database can be placed on, empty when there is no choice. */
export function useDatabaseServerOptions() {
  const { data: servers = [] } = useLiveQuery(() => serverCollection);
  const isSwarm = useIsSwarm();
  return isSwarm === true ? databaseServerOptions(servers) : [];
}

export function DatabaseServerSection() {
  const form = useFormContext();
  const hostName = useSelector(form.store, (s) => s.values.hostName);
  const picked = useSelector(form.store, (s) => s.values.databaseServerName);
  const options = useDatabaseServerOptions();
  if (options.length === 0 || hostName !== null) return null;

  return (
    <>
      <div className="h-4.5" />
      <SectionHeader
        title="Server"
        sub="The machine this database runs on. Its data stays there and does not move with it."
      />
      <Card className="mt-2.5 rounded-md">
        <CardContent>
          <Select
            items={options}
            value={selectedDatabaseServer(options, picked)?.value ?? null}
            onValueChange={(name) => form.setFieldValue("databaseServerName", name)}
          >
            <SelectTrigger aria-label="Server" className="w-full">
              <SelectValue placeholder="Choose a server" />
            </SelectTrigger>
            <SelectContent>
              {options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardContent>
      </Card>
    </>
  );
}
