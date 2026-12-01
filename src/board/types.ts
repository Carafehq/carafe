export type BoardSource = "observed" | "stated";

export interface BoardSession {
  tool: string;
  id: string;
  title: string;
}

/** Board labels stay compact enough for the active-row and hook surfaces. */
export function boardTitle(value: string | null | undefined): string {
  const clean = (value ?? "untitled").replace(/\s+/g, " ").trim() || "untitled";
  return clean.length <= 60 ? clean : `${clean.slice(0, 59).trimEnd()}…`;
}

export interface BoardEvent {
  v: 1;
  id: string;
  ts: string;
  writer: string;
  session: BoardSession;
  seq?: number;
  kind: string;
  source: BoardSource;
  data: Record<string, unknown>;
}

export interface WorkspaceRecord {
  path: string;
  label: string;
  createdAt: string;
}

export interface WriterRecord {
  id: string;
  host: string;
  user: string;
  createdAt: string;
}

export interface BoardReservation {
  path: string;
  until: string;
  since: string;
  note?: string;
  session: BoardSession;
  writer: string;
}

export interface BoardSessionView {
  session: BoardSession;
  writer: string;
  latestTs: string;
  branch: string | null;
  touched: Array<{ path: string; ts: string }>;
  active: boolean;
}

export interface BoardReadModel {
  workspace: WorkspaceRecord;
  events: BoardEvent[];
  active: BoardSessionView[];
  reservations: BoardReservation[];
  notes: BoardEvent[];
  recent: BoardEvent[];
}
