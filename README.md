<img src="app/src-tauri/icons/icon.png" alt="unspiv icon" width="128" height="128">

# unspiv

A desktop app for browsing, viewing, and exporting Unity and Unreal Engine assets, Spine animations, and Live2D models. It also reads many other formats, including 3D files, images, audio, video, fonts, and text. See [Supported Formats](#-supported-formats) for the full list.

- [Getting Started](#-getting-started)
- [Keyboard and Mouse](#%EF%B8%8F-keyboard-and-mouse)
- [Exporting](#-exporting)
- [Comparing with an Older Version](#-comparing-with-an-older-version)
- [Picking Meshes, Parts, and Parameters](#%EF%B8%8F-picking-meshes-parts-and-parameters)
- [Supported Formats](#-supported-formats)
- [Development](#-development)
- [Third-Party Software](#-third-party-software)

## 🏁 Getting Started

1. Download the app for your system from [Releases](https://github.com/lmmtrr/unspiv/releases).
2. Start it and drop a folder, file, or archive onto the window. You can drop a whole game folder.
3. Select an item in the list.

### 🍎 macOS

The app is built for Apple silicon. If macOS says it is damaged and cannot be opened, remove the quarantine attribute:

```bash
xattr -dr com.apple.quarantine /path/to/unspiv.app
```

### 🐧 Linux

Turn on **Executable as Program** in the file's properties, or run:

```bash
chmod +x /path/to/unspiv
/path/to/unspiv
```

## ⌨️ Keyboard and Mouse

| Action                                    | Shortcut                   |
| ----------------------------------------- | -------------------------- |
| ⚙️ Open/Close Settings                    | `Q`                        |
| 🗂️ Open/Close Thumbnails                  | `W`                        |
| ⏮️ Previous Scene                         | `A`                        |
| ⏭️ Next Scene                             | `S`                        |
| ◀️ Previous Animation                     | `Z`                        |
| ▶️ Next Animation                         | `X`                        |
| ⏯️ Play/Pause                             | `Space`                    |
| 📷 Export Image                           | `E`                        |
| 🖼️ Export Image Sequence                  | `D`                        |
| 💾 Export Video                           | `C`                        |
| 🦴 Export Model                           | `R`                        |
| 📦 Export Source Files                    | `G`                        |
| 🗃️ Export All Shown Items                 | `B`                        |
| 🗄️ Export Source Files of All Shown Items | `V`                        |
| 🖥️ Toggle Fullscreen                      | `F11`                      |
| ❌ Exit                                   | `Ctrl/Cmd+W`, `Ctrl/Cmd+Q` |

| Mouse                        | Action                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| Left-drag                    | Use the tool selected in the view tool panel: move (default), rotate, zoom, or pick |
| `Alt` + drag                 | Rotate                                                                              |
| `Shift` + drag               | Zoom                                                                                |
| Middle-drag or wheel         | Zoom                                                                                |
| Right-click                  | Open the shortcut menu                                                              |
| Hold `Ctrl` (`Cmd` on macOS) | [Pick meshes, parts, or parameters](#%EF%B8%8F-picking-meshes-parts-and-parameters) |

Shortcuts and modifier keys can be changed in **Settings → Shortcuts**. Some commands have no default key; assign one there, or tick a command's checkbox to show it in the right-click menu.

## 👁️ Picking Meshes, Parts, and Parameters

Hold `Ctrl` (`Cmd` on macOS), or select the pick tool, to list what is under the cursor. For Spine and Live2D, the list depends on what the sidebar shows:

| Model         | Sidebar        | Listed items                                        | `←` / `→`                     |
| ------------- | -------------- | --------------------------------------------------- | ----------------------------- |
| Spine, Live2D | **Parameters** | Parameters that move the visible meshes             | Decrease / increase the value |
| Live2D        | **Parts**      | Whole parts                                         | Show / hide                   |
| Spine, Live2D | Anything else  | Single meshes (Spine attachments, Live2D Drawables) | Show / hide                   |
| 3D models     | Any            | Parts, one per material                             | Show / hide                   |

- Use `↑` / `↓` to select an item. `Enter` or a click also shows or hides it.
- `●` marks a visible item and `○` a hidden one. Hidden items are listed too, and are outlined when selected.
- For a parameter, the area it moves is highlighted. Hold `←` / `→` to keep changing the value.
- Changes also appear in the sidebar.

## 📦 Exporting

| Command                                    | Result                                                                                                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Export Model**                           | The current model. 3D models are saved as GLB.                                                                                                                                |
| **Export Source Files**                    | The original files of the current Unity or Unreal 3D model, in their original folder structure.                                                                               |
| **Export All Shown Items**                 | Every item shown in the list. 3D models are saved as GLB; other items are extracted.                                                                                          |
| **Export Source Files of All Shown Items** | The original files of every item shown in the list, in a new folder. Each 3D model gets its own folder (models stored in one file share it). Other items are grouped by kind. |

Options in **Settings → Export**:

- **Maps in GLB**: GLB files include normal, occlusion, emission, and metallic maps. This can be turned off.
- **HDR textures**: Half, float, and BC6H textures can be saved as EXR.
- **Shared files**: See below.

### Shared files

When source files are exported, a file that another model folder already holds at the same path with the same content is moved to a `_shared` folder next to the model folders, so it is stored only once. unspiv also reads `_shared`, so each model folder still opens on its own.

To give every model folder a full copy instead, turn off **Put files shared with other model folders in \_shared**.

## 🔍 Comparing with an Older Version

The **Compare with an older version folder** command shows what changed between two versions of a game's files. It has no default key, so first assign one or add it to the right-click menu in **Settings → Shortcuts**.

1. Open the folder of the newer version.
2. Run the command and select the folder of the older version.
3. The list now shows only added and changed items. Click the **Diff** chip to switch between these and all items.

## 🌐 Supported Formats

**🧊 3D**

- **Unity**: AssetBundles, serialized files, and WebGL containers, including UnityCN
- **Unreal Engine**: `.uasset` / `.umap` / `.uexp` / `.ubulk`, `.pak` (v1-11), and IoStore (`.utoc` / `.ucas`), with Oodle compression. Containers are read in place, without unpacking.
- **Generic**: glTF / GLB / VRM / OBJ / STL / FBX / PMX / PMD
- **Motions**: `.vmd` for PMX / PMD and `.vrma` for VRM, placed in the same folder as the model
- **3DMigoto mods**: `.ini` files that bind the vertex buffer, index buffer, and `drawindexed` in one command list. Shown in the bind pose, without bones.

**🎭 2D**

- **Spine**: 3.6-4.3
- **Live2D Cubism**: 2.1 and 3.x-5.x

**🖼️ Media**

- **Images**: PNG / JPEG / WebP / GIF / BMP / AVIF / ICO / SVG / DDS / TGA / TIFF / PSD / PSB
- **Audio**: MP3 / WAV / OGG / Opus / M4A / AAC / FLAC, CRI ACB / AWB / ADX / HCA / Wwise WEM (Vorbis / PTADPCM / PCM)
- **Video**: MP4 / WebM / MOV / MKV / OGV / CRI USM (MPEG-1 / H.264 / VP9) / Bink2
- **Fonts**: TTF / OTF / WOFF / WOFF2 / TTC
- **Text**: Plain text, JSON / XML / YAML / TOML / HTML

## 🚀 Development

Install these first:

- [Bun](https://bun.sh)
- [Rust](https://www.rust-lang.org/tools/install)
- The [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS

```bash
git clone https://github.com/lmmtrr/unspiv.git
cd unspiv/app
bun install
```

Then, in the `app` folder:

| Command               | Purpose                           |
| --------------------- | --------------------------------- |
| `bun run tauri dev`   | Run the app in development mode   |
| `bun run tauri build` | Build the app                     |
| `bun run verify`      | Run the type checks and all tests |

## 📚 Third-Party Software

- [Tauri](https://github.com/tauri-apps/tauri) ([MIT](https://github.com/tauri-apps/tauri/blob/dev/LICENSE-MIT))
- [Babylon.js](https://github.com/BabylonJS/Babylon.js) ([Apache-2.0](https://github.com/BabylonJS/Babylon.js/blob/master/license.md))
- [babylon-mmd](https://github.com/noname0310/babylon-mmd) ([MIT](https://github.com/noname0310/babylon-mmd/blob/main/LICENSE))
- [PixiJS](https://github.com/pixijs/pixijs) ([MIT](https://github.com/pixijs/pixijs/blob/dev/LICENSE))
- [Spine Runtimes](https://github.com/EsotericSoftware/spine-runtimes) ([Spine Runtimes License](https://github.com/EsotericSoftware/spine-runtimes/blob/master/LICENSE))
- [untitled-pixi-live2d-engine](https://github.com/Untitled-Story/untitled-pixi-live2d-engine) ([MIT](https://github.com/Untitled-Story/untitled-pixi-live2d-engine/blob/master/LICENSE))
- [Mediabunny](https://github.com/Vanilagy/mediabunny) ([MPL-2.0](https://github.com/Vanilagy/mediabunny/blob/main/LICENSE))
- [ww2ogg](https://github.com/hcs64/ww2ogg) ([BSD-3-Clause](https://github.com/hcs64/ww2ogg/blob/master/COPYING)) and [vgmstream](https://github.com/vgmstream/vgmstream) ([ISC](https://github.com/vgmstream/vgmstream/blob/master/COPYING)), for Wwise codebooks and decoding

## 📄 License

unspiv itself is released under the [MIT License](LICENSE). The third-party software above keeps its own licenses.
