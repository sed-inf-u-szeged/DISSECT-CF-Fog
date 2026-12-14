/** A results display preset only. It never writes a controller preference or recomputes a decision. */
export const TRAINABLE_FAMILIES=['LSTM','TCN','GRU','PatchTST'] as const;
export function scopeMatches(model:string,scope:string):boolean {
  return scope==='all'||(scope==='baselines'?!TRAINABLE_FAMILIES.includes(model as any):model===scope);
}
export function hiddenForScope<T extends string>(models:readonly T[],scope:string):Set<T> {
  return new Set(models.filter(m=>!scopeMatches(m,scope)));
}
export function mobilityViewMethod(scope:string):string {
  return scope==='all'?'selected':scope==='baselines'?'velocity':scope==='LSTM'?'lstm':scope;
}
