export const TRANSPORT_CHANGES: readonly { name: string; expected: string; replacement: string }[];
export function changeTransport(source: string): string;
export function runForge(document: string, out: string): void;
export function generateClient(document: string, out: string): void;
