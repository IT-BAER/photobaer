# Scripting

File > Scripts > Browse… runs a script on the open documents: a photobaer script (`.js`, the `app` object below),
a Photoshop ExtendScript (`.jsx`) or a Photoshop UXP script (`.psjs`, or a `.js` that calls `require('photoshop')`).
Compiled `.jsxbin` files are refused. Pick several files at once to give a `.jsx` the files it `#include`s; the
script is the picked file no other one includes. While a script runs, the
same menu item reads Stop Script and ends it.

The script runs in its own Web Worker: it has no access to the page, the DOM or the editor's memory. It
edits documents only through the global `app` object. It is not a sandbox: like any script of this site it can
use the network and the site's browser storage, so run only scripts you trust. The file is the body of an `async` function, so
`await` works at the top level. An uncaught error ends the script and its message appears as an error toast.

## `app`

| Call | Result |
|------|--------|
| `await app.document()` | The active document (`DocInfo` in `app/src/worker/types.ts`), or `null`: `name`, `width`, `height`, `depth`, `layers` (tree of `LayerNode`: `id`, `name`, `kind`, `visible`, `opacity`, `blend`, `children`, ...), `selection`, `docs` (open tabs). |
| `await app.call(op, ...args)` | Runs one editor command on the active document and returns its result (usually the new `DocInfo`). |
| `await app.alert(message)` | Shows a message box and waits until it is closed. |
| `await app.download(name, type?, quality?)` | Downloads the flattened active document. `type`: `image/png` (default), `image/jpeg` or `image/webp`; `quality` 0..1 for JPEG and WebP (default 0.92). |
| `await app.open(source, name?)` | Opens a document and returns it (`DocInfo`). `source`: a URL the script fetches, or bytes (`Uint8Array`/`ArrayBuffer`) with `name` for the file name. |
| `await app.save(name)` | Saves the active document as a download; the extension picks the format (PSD when there is none) and marks it saved. |
| `await app.close()` | Closes the active document without asking; returns the document that is active after, or `null`. |

ExtendScript and UXP scripts get Photoshop's document object model instead; see below.

## Commands

`app.call` accepts the commands an action can record: the editor's worker API functions in
`app/src/engine.worker.ts`, except the ones listed in `NO_RECORD` in `app/src/actions.ts` (opening,
saving, closing, switching documents, undo and redo, settings and fonts). Arguments are the same as in the
worker; layer ids come from `app.document()`. Each command is one history step, so Edit > Undo reverts a
script step by step.

Common commands:

| Command | Arguments |
|---------|-----------|
| `addLayer` | `above` (layer id), `name?` |
| `deleteNode` | `id` |
| `setProps` | `id`, `{ name?, visible?, opacity? (0..1), blend?, fill? }` |
| `command` | `'fill'` or `'invert'`, `id`, `'pixels'`, `rgba?` (`[r, g, b, a]`, 0..255) |
| `select` | `{ kind: 'rect', x, y, w, h }`, `'new'`, `false`, `0`, `'Rectangular Marquee'` |
| `selectCommand` | `'all'`, `'deselect'` or `'inverse'` |
| `mergeNodes` | `ids`, `'down' \| 'layers' \| 'visible' \| 'stamp' \| 'flatten'` |
| `imageSize` | `width`, `height`, `'bicubic'`, `scaleStyles`, `resolution \| null` |
| `deleteEmptyLayers`, `flattenAllLayerEffects`, `flattenAllMasks` | none |

## Example

```js
// Adds a half-transparent red layer above the top layer and downloads the result.
const doc = await app.document();
if (!doc) throw new Error('Open a document first.');
let d = await app.call('addLayer', doc.layers.at(-1).id, 'Tint');
const tint = d.layers.at(-1).id;
await app.call('command', 'fill', tint, 'pixels', [255, 0, 0, 255]);
await app.call('setProps', tint, { opacity: 0.5, blend: 'multiply' });
await app.download(`${doc.name}-tinted.png`);
```

## ExtendScript and UXP

Both run in their own worker (`app/src/app/script.worker.ts`) over one Photoshop document object model
(`app/src/app/scriptDom.ts`) that maps each member to the commands above. A member Photoshop has but photobaer
cannot run throws `not supported in photobaer: <member>`; such an error ends the script with that message.

**Synchronous calls.** ExtendScript is synchronous (`doc.layers.length` is a plain read), the editor answers
asynchronously. The page is always cross-origin isolated (the engine needs it, see `vite.config.ts` and the README
hosting note), so the script worker blocks on each request with `Atomics.wait` on a `SharedArrayBuffer` while the
page answers (`app/src/app/scriptBridge.ts`). Scripts run unchanged: loops, closures, try/catch and getters behave as
in Photoshop, and no source transform is involved. Limits: a page without the COOP/COEP headers cannot run
ExtendScript or UXP scripts (it cannot run the editor either); every DOM read is one round trip to the page, so a
loop over thousands of layers is slower than in Photoshop; Stop Script ends the worker even while it waits.

| Area | ExtendScript (`.jsx`) | UXP (`.psjs`) |
|------|------------------------|-----------------|
| Entry | `app`, plus `activeDocument`, `documents`, `preferences` as globals | `require('photoshop')`: `app`, `action.batchPlay`, `core.executeAsModal`, `constants`; top-level `await` works |
| Application | `activeDocument` (get/set), `documents` (`add`, `getByName`), `foregroundColor`, `backgroundColor`, `preferences.rulerUnits`, `displayDialogs`, `open(file)`, `openDialog()`, `doAction(action, set)` | the same, plus `createDocument`, `showAlert`, `actionTree` (sets with `actions[i].play()`), `PathPointInfo`, `SubPathInfo`; methods return promises |
| Document | `name`, `width`, `height` (UnitValue in the ruler units), `resolution`, `mode`, `bitsPerChannel`, `layers`, `artLayers`, `layerSets`, `activeLayer`, `selection`, `channels`, `componentChannels`, `pathItems`, `historyStates`, `activeHistoryState` (get/set), `resizeImage`, `resizeCanvas`, `crop`, `trim`, `flatten`, `mergeVisibleLayers`, `flipCanvas`, `rotateCanvas`, `changeMode`, `convertProfile`, `duplicate`, `paste`, `close`, `save`, `saveAs` (JPEG, PNG, PSD, TIFF, BMP, Targa options), `exportDocument` (Save for Web JPEG/PNG), `suspendHistory` | the same with px numbers, plus `createLayer`, `createLayerGroup`, `groupLayers`, `closeWithoutSaving`, `saveAs.psd/jpg/png/bmp` |
| Layers | `name`, `visible`, `opacity`, `fillOpacity`, `blendMode`, `kind`, `bounds`, `isBackgroundLayer`, locks, `grouped`, `translate`, `rotate`, `resize`, `duplicate`, `remove`, `move`, `merge`, `clear`, `invert`, `desaturate`, `autoContrast`, `autoLevels`, `equalize`, `posterize`, `threshold`, `adjustBrightnessContrast` and the `apply*` filters (Gaussian, Motion, Radial, Box, Smart, Surface Blur, Blur/More, Average, Add Noise, Median, Despeckle, Dust & Scratches, Sharpen/More/Edges, Unsharp Mask, High Pass, Maximum, Minimum, Offset, Find Edges, Solarize, Emboss, Facet, Fragment, Mosaic, Crystallize, Pointillize, Pinch, Twirl, Spherize, Ripple, Clouds, Difference Clouds, Fibers), `textItem` (`contents`, `size`, `font`, `color`, `position`, `justification`, `kind`), `kind = LayerKind.TEXT` on an empty layer | the same, plus `delete`, `scale`, `bringToFront`, `sendToBack`, `textItem.characterStyle`, `textItem.paragraphStyle` |
| Selection | `select`, `selectAll`, `deselect`, `invert`, `feather`, `expand`, `contract`, `smooth`, `fill`, `stroke`, `copy`, `cut`, `clear`, `bounds`, `store`, `load`, `makeWorkPath` | the same, plus `selectRectangle`, `selectEllipse`, `selectPolygon`, `inverse` |
| Values | `SolidColor` (`rgb`, `hsb`, `cmyk`, `lab`, `gray`), `RGBColor`, `HSBColor`, `CMYKColor`, `UnitValue`, `PathPointInfo`, `SubPathInfo`, the enums (`BlendMode`, `LayerKind`, `SaveOptions`, `ResampleMethod`, `Units`, `DialogModes`, `ElementPlacement`, `AnchorPosition`, `DocumentMode`, `Justification`, `TextType`, `ChannelType`, `PathKind`, `ShapeOperation`, `PointKind`, `ToolType`, ...) | `app.SolidColor`, `constants.*` as strings |
| Descriptors | `executeAction`, `executeActionGet`, `ActionDescriptor`, `ActionReference`, `ActionList`, `charIDToTypeID`, `stringIDToTypeID`, `typeIDToStringID` | `batchPlay` with `_obj` descriptors |
| Globals | `$` (`writeln`/`write` to the browser console, `sleep`, `os`, `version`, `fileName`, `evalFile` of picked files), `alert`, `confirm`, `prompt`, `localize`, `File`, `Folder` | `require('uxp').storage.localFileSystem.getFileForOpening/getFileForSaving`, `entrypoints` (no-op) |

Descriptor events that run (same for `executeAction` and `batchPlay`): `make` (layer, group, document), `set`
(layer name, opacity, fill opacity, blend mode, visibility; the selection to all, none or a rectangle/ellipse),
`select` (layer by target, name, ID or index; document), `delete`, `duplicate`, `hide`, `show`, `gaussianBlur`,
`imageSize`, `canvasSize`, `fill` (foreground, background, white, black, gray, a color), `move` (by an offset),
`flattenImage`, `mergeVisible`, `invert`, `get` (layer, document, application properties) and `play` (an action of
the Actions panel by action and set name). Any other event throws `not supported in photobaer: action "<event>"`.
`batchPlay` returns `{ _obj: 'error', result, message }` for a descriptor that fails (`result` -25920 when photobaer
does not run that event) and stops there unless `continueOnError` is set; `synchronousExecution` returns the results
directly; with `dialogOptions: 'display'` the call rejects with the error.

**Files.** Browsers do not give scripts paths. `#include`, `File.read` and `app.open` work on files the user picked
(with the script, or in the script's own open dialog, `File.openDialog` / `getFileForOpening`); `fsName` of such a
file is its name. `new File("~/Desktop/out.jpg")` is fine as a save target: `saveAs` downloads `out.jpg`.
`saveAs` to `new File(folder + "/out.jpg")` with a folder from `Folder.selectDialog` writes into that folder, and
to a file from the save dialog writes into that file when its extension matches the saved format (otherwise it
downloads under the format's name); both keep the JPEG/PNG/WebP quality of the save options.
`File.open('w'|'a'|'e')`, `write`, `writeln`, `close` (and UXP `entry.write`) write text files: to a file from the
save dialog or a folder from `Folder.selectDialog` / `getFolder`, otherwise through the save picker (a download when
the browser has no File System Access API). `encoding` takes UTF-8, UTF-16 and single-byte encodings; `lineFeed`
applies to written line breaks. `File.saveDialog` and `Folder.selectDialog` use the File System Access API (Chrome,
Edge, Opera); without it `File.saveDialog` asks for a name (saveAs downloads) and `Folder.selectDialog` throws.

**ScriptUI.** `new Window(type, title?, bounds?, properties?)` and resource strings (`new Window("dialog { text: 'Title',
g: Group { e: EditText { text: 'x' } } }")`, also in `add`) build the window in the script worker
(`app/src/app/scriptUi.ts`); the page renders it as a photobaer dialog. Types: `dialog` blocks in `show()`;
`palette` and `window` do not block and stay open until `close()` or the end of the script.

| Area | Supported |
|------|-----------|
| Containers | `group`, `panel`, `tabbedpanel` with `tab` (`selection`), `add`, `remove`, `findElement`, children by resource name |
| Controls | `statictext`, `edittext` (`multiline`, `readonly`, `noecho`), `button`, `checkbox`, `radiobutton` (siblings exclusive), `dropdownlist` and `listbox` (`items`, `add('item' \| 'separator')`, `remove`, `removeAll`, `find`, `selection`, `multiselect`, `numberOfColumns`, `columnTitles`, `showHeaders`, `subItems`), `slider`, `scrollbar`, `progressbar` (`value`, `minvalue`, `maxvalue`), `image`, `iconbutton` (`toggle`) |
| Layout | `orientation` (`row`, `column`, `stack`), `alignChildren`, `alignment`, `spacing`, `margins`, `preferredSize`, `size`, `bounds` (children that all have bounds are placed absolutely), `characters`, `justify`, `graphics.font` (`ScriptUI.newFont`), `graphics.foregroundColor`/`backgroundColor` (`newPen`/`newBrush` with a color) |
| State | `text`, `value`, `enabled`, `visible`, `helpTip`, `active`, `properties.name` |
| Events | `onClick`, `onChange`, `onChanging`, `onDoubleClick`, `addEventListener`, `notify`; window `onShow`, `onClose` (returning `false` keeps it open) |
| Window | `show()` returns the value of `close(n)`; a button without `onClick` closes a dialog with 1 when it is the `defaultElement` (or named or labeled OK) and 2 when it is the `cancelElement` (or Cancel); Enter clicks the default element, Escape the cancel element; the close box and `close()` without a value return 2. `update()`, `center()`, `hide()`, `layout.layout()`, `Window.alert/confirm/prompt/find` |
| ScriptUI | `version`, `environment.keyboardState` (modifier keys of the last event), `FontStyle`, `newFont`, `newImage`, `applicationFonts` |

Images (`image`, `iconbutton`, `ScriptUI.newImage`, list item `image`) show a picked `File` or a path whose file name
was picked, and PNG, GIF or JPEG data embedded as a binary string; any other path shows its name. Palette events
(a Stop button in a progress palette) run their handlers when the script calls `update()` on the palette or shows a
dialog; changes to a palette reach the page before the next editor request. Not supported: `treeview`,
`flashplayer`, custom drawing (`onDraw` and the `graphics` drawing methods) and `ScriptUI.events`.

**BridgeTalk.** photobaer is the only application in the browser. `BridgeTalk.appName` is `photoshop`;
`getSpecifier`, `isRunning`, `launch`, `getStatus` (`IDLE`), `bringToFront` and `getDisplayName` answer for
`photoshop` and `photobaer` (with or without a version); other applications are not installed (`null`, `false`,
`ISNOTINSTALLED`). `new BridgeTalk()` with `target`, `body`, `onReceived`, `onResult`, `onError` and `send()`: a
message to `photoshop` or `photobaer` calls `onReceived`, runs its body as a script in this app and calls `onResult`
with the value of the body's last expression as text in `body`, all before `send()` returns true (an error in the
body calls `onError` with its message). A message to any other target calls `onError` with
`"<target>": application is not available in photobaer` and `send()` returns false.

**Other limits.** The active layer is the editor's active layer and `activeLayer =` selects in the Layers panel;
`foregroundColor` and `backgroundColor` are the toolbar's colors. `PathItem.strokePath` strokes 1 px with the
foreground color; `fillPath` takes no blend mode, opacity or feather; the first history state is named Open.
