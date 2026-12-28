import { useEffect } from 'react';
import { findModuleExport, type Router } from '@decky/ui';

export type SteamWindow = NonNullable<typeof Router.WindowStore.GamepadUIMainWindowInstance>;
export type CompositionHook = (level: number) => unknown;
type CompositionStore = {
  AddMinimumCompositionStateRequest(level: number, name: string): void;
  RemoveMinimumCompositionStateRequest(level: number, name: string): void;
};

export function findCompositionHook(steam: SteamWindow, name: string): CompositionHook | undefined {
  const useComposition = findModuleExport(value => {
    if (typeof value !== 'function') return false;
    const source = String(value);
    return source.includes('AddMinimumCompositionStateRequest')
      && source.includes('ChangeMinimumCompositionStateRequest')
      && source.includes('RemoveMinimumCompositionStateRequest')
      && !source.includes('m_mapCompositionStateRequests');
  });
  if (typeof useComposition === 'function') return useComposition;

  // Steam's ES module build keeps this hook private but exposes the same store on the window.
  const store = (steam as SteamWindow & { CompositionStateStore?: CompositionStore }).CompositionStateStore;
  if (typeof store?.AddMinimumCompositionStateRequest !== 'function'
      || typeof store.RemoveMinimumCompositionStateRequest !== 'function') return undefined;

  return function useWindowComposition(level) {
    useEffect(() => {
      store.AddMinimumCompositionStateRequest(level, name);
      return () => store.RemoveMinimumCompositionStateRequest(level, name);
    }, [level]);
  };
}
