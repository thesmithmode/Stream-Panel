/** Guards asynchronous person reads against a newer selection or period. */
export function createPersonSelectionGate() {
  let generation = 0;
  const reads = { person: 0, stats: 0 };
  let current: { id: string; period: string } | undefined;

  return {
    beginRead(resource: keyof typeof reads) {
      return { generation, sequence: ++reads[resource] };
    },
    isLatestRead(read: { generation: number; sequence: number }, resource: keyof typeof reads) {
      return read.generation === generation && read.sequence === reads[resource];
    },
    begin(id: string, period: string) {
      generation += 1;
      current = { id, period };
      return generation;
    },
    currentRequest() {
      return generation;
    },
    isCurrent(request: number, id: string, period: string) {
      return request === generation && current?.id === id && current.period === period;
    },
    clear() {
      generation += 1;
      current = undefined;
    },
  };
}
