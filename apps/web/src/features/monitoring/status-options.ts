import { INCIDENT_STATUS_LABEL, INCIDENT_STATUSES } from "@otterdeploy/shared/monitoring";

/** The four incident states as select options, in lifecycle order. */
export const STATUS_OPTIONS = INCIDENT_STATUSES.map((value) => ({
  value,
  label: INCIDENT_STATUS_LABEL[value],
}));
