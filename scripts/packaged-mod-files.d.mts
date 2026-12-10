/** Each file a built v2 plugin's manifest names that the app must carry, relative to `dist/modv2`. */
export function modManifestFiles(modRoot: string): Promise<string[]>;
/** Copy the manifest-named mod files into the packed app root, then fail if any is still missing. */
export function restorePackagedModFiles(appRoot: string, sourceRoot?: string): Promise<string[]>;
/** The app root electron-builder packed, from its `afterPack` context. */
export function packedAppRoot(context: { appOutDir: string; packager: { appInfo: { productFilename: string } } }): string;
/** electron-builder's `afterPack` hook. */
export default function afterPack(context: { appOutDir: string; packager: { appInfo: { productFilename: string } } }): Promise<void>;
