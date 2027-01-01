import { useCallback, useEffect, useState } from "react";
import {
  pluginAssetManager,
  type BackgroundAssetsSnapshot,
} from "../lib/pluginAssetManager";

/**
 * Coordinates fast-start incremental loading of lazy feature plugins &
 * background downloading/IndexedDB caching of large calibration/ontology files.
 */
export function useBackgroundPlugins(enabled = true) {
  const [snapshot, setSnapshot] = useState<BackgroundAssetsSnapshot>(() =>
    pluginAssetManager.getSnapshot()
  );

  useEffect(() => {
    const unsub = pluginAssetManager.subscribe(() => {
      setSnapshot(pluginAssetManager.getSnapshot());
    });
    if (enabled) {
      pluginAssetManager.startBackgroundPipeline();
    }
    return unsub;
  }, [enabled]);

  const pause = useCallback(() => pluginAssetManager.pause(), []);
  const resume = useCallback(() => pluginAssetManager.resume(), []);
  const retryMissing = useCallback(() => pluginAssetManager.retryMissing(), []);
  const clearCachedPacks = useCallback(
    () => pluginAssetManager.clearCachedPacks(),
    []
  );
  const preloadPluginNow = useCallback(
    (id: string) => pluginAssetManager.preloadPluginNow(id),
    []
  );
  const setItemEnabled = useCallback(
    (id: string, on: boolean) => pluginAssetManager.setItemEnabled(id, on),
    []
  );

  return {
    snapshot,
    pause,
    resume,
    retryMissing,
    clearCachedPacks,
    preloadPluginNow,
    setItemEnabled,
  };
}
