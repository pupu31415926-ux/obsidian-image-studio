# Image Studio

Make images in Obsidian feel like images in Notion: drag the edges to resize, set an exact size that keeps proportions, align left, center or right, wrap text around an image, add captions, put images side by side, and view them full size. You can also crop, rotate and annotate an image — including images hosted online, which are uploaded again with PicGo. Everything is saved in the image link, so your notes stay plain Markdown.

让 Obsidian 里的图片拥有 Notion 般的体验：拖动边缘调整大小、按比例输入精确尺寸、靠左 / 居中 / 靠右、文字环绕、图片标题（图注）、多图并排，以及查看原图；还可以裁剪、旋转和标注图片，网络图片（图床）编辑后通过 PicGo 重新上传。所有设置都保存在图片链接里，笔记仍保持纯 Markdown 格式。

Interface languages: English, 简体中文, 繁體中文, 日本語, 한국어, Español, Français, Deutsch, Русский, Português. By default it follows Obsidian's language; you can pick one in the plugin's settings.

[中文说明](#中文说明)

## Features

### Resize
- **Drag the edges**: hover an image and drag the handle on its left or right edge. Centered images grow evenly on both sides, like in Notion. A badge shows the width in pixels and as a percentage of the line. The width snaps to 10 px; hold **Shift** or **Alt** for 1 px steps. **Esc** while dragging leaves the image as it was.
- **Exact size, proportional**: the ruler button opens a size dialog. Type a width *or* a height in px and the other follows the image's aspect ratio. Quick buttons set 25 / 33 / 50 / 75 / 100 % of the line width. They already subtract the gap between side-by-side images, so two images at 50 % or three at 33 % fill a line exactly.
- Obsidian's own corner resize keeps working alongside.

### Hover toolbar
Hover an image to show the toolbar at its top-left corner (Obsidian's own image buttons at the top-right stay free):
- **Align left / center / right** relative to the width of the note. Click the active button again to clear it.
- **Float left / right with text wrap**: the image floats and the following text flows beside it, blog-style. Text can start on the image's own line. Wide images are shrunk to about 45 % of the line when you switch it on. The horizontal and vertical spacing between image and text are set in the plugin's settings.
- **Caption**: shown directly under the image, centered and wrapped to the image's width. Click a caption to edit it. Images have no caption until you add one; plain alt text such as a file name or "Untitled" is never shown as a caption.
- **Edit image** (pencil): crop, rotate, annotate — see below.
- **Size**: the proportional size dialog described above.
- **More (⋯)**: view full size, fit to width, original size, copy image, copy embed, open in a new tab, copy debug info.

### Edit the image itself
The pencil button (also in the ⋯ menu) opens an editor:

- **Crop** (C): the crop box starts as the whole picture; drag its edges or corners, drag inside it to move it, or drag on the picture to draw a new one. Pick a fixed proportion (original, 1:1, 4:3, 16:9) or hold Shift. Enter crops, Esc cancels.
- **Rotate** left / right, **flip**. Works while cropping too. Annotations go along and can still be changed afterwards; texts and numbers stay upright.
- Annotate with **arrows** (A), **boxes** (R), **ellipses** (O), a **pen** (P), a see-through **highlighter** (H), **text** (T), **numbered steps** ① ② ③ (N, numbered automatically) and **mosaic** (M) to hide details — drag a rectangle, or switch to the mosaic **brush** and paint over what to hide (press M again to switch). Seven colors and three sizes. Hold Shift for straight lines, squares, circles and 15° arrow angles.
- **Text** can have several lines (Shift+Enter) and a filled background (the button next to the sizes). It uses a font that suits Chinese, Japanese and Korean too.
- **Adjust** what you drew: the shape you just drew stays selected; drag its handles to resize it (Shift keeps the proportion) or an arrow's ends to move them; the arrow keys nudge it (Shift: 10 steps). **Select** (V) any annotation to move it, recolor it, resize it or delete it (Delete). Double-click a text to change it.
- **Zoom** with Ctrl/Cmd + wheel (or a trackpad pinch), the + / − buttons, `1` for 100 % and `0` to fit. **Pan** with the wheel, by holding Space and dragging, or with the middle mouse button. On a touch screen, two fingers zoom and pan.
- **Copy** (Ctrl/Cmd+C) puts the edited picture on the clipboard, e.g. to paste it into a chat without saving.
- The editor remembers your last tool, color and size.
- Undo / redo with Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z (or Ctrl+Y). **Ctrl/Cmd+S** saves. Esc cancels the current step; with unsaved changes you are asked first.

Saving never overwrites the original. The edited picture is saved as a new image named `<name>-edit-xxxxx` and the link is pointed at it, keeping alignment, caption and width:

- **Images in your vault** are saved next to the original.
- **Online images** (`![](https://…)`, for example an image-hosting repository on GitHub) are uploaded through **PicGo** or **PicList** running on your computer, with the image host you already set up there. The plugin never sees your token. Turn on PicGo's server (PicGo → Settings → Server, default port 36677; `127.0.0.1:36677` is enough as its address in the settings). Links to a GitHub page (`github.com/…/blob/…`) are downloaded from `raw.githubusercontent.com`. If the upload fails, your work stays open: try again, or save the picture in your vault instead.

By default JPEG and WebP stay JPEG and WebP (also when the address has no extension) and other formats are saved as PNG. In settings you can choose the format (PNG, JPEG, WebP), the JPEG / WebP quality and a maximum size (longest side), so uploads to your image host stay small. Uploading online images needs the desktop app; on a phone or tablet the edited picture can be saved in your vault instead.

### Side by side
Put several images on one line, separated by spaces:

```markdown
![[a.png|Figure 1|300]] ![[b.png|Figure 2|300]]
```

They are laid out in a row, each with its own caption underneath. A row that is too wide shrinks to fit instead of wrapping. Give every image in a row the same height in the size dialog to line them up.

### Full-size viewer
Open it from the ⋯ menu, or with the command *View images in current note*. It holds every image of the note, also those scrolled out of view. Scroll (or pinch) to zoom, double-click to zoom in and out, drag to pan, ← / → (or swipe) to browse, `0` to fit, Esc or a click beside the image to close. Double-click to open can be turned on in settings.

### Works everywhere images are shown
Live Preview, Reading view, embedded notes and Obsidian's **Export to PDF**. Images inside a line of text (formula images, icons in headings) are left untouched. Both `![[image.png]]` and `![](image.png)` links are supported, including links inside Markdown tables.

### Image links that don't load
An online picture that can't be loaded shows a notice in its place, with its address and buttons to **retry**, **copy the address** or **open it in the browser**. A link to a GitHub *page* (`github.com/…/blob/…`) never shows a picture; the notice offers to change it to the picture's own address (`raw.githubusercontent.com/…`).

The command **Check image links in this note** checks every image of the note at once: GitHub page links, addresses that return an error or no image, and vault images that don't exist. It can fix all GitHub page links in one go; ordinary links to the same pages are left alone.

## What is stored where

Everything is written into the image link itself, in Obsidian's own syntax:

```markdown
![[photo.png|center|Sunset at the beach|420]]
![center|Sunset at the beach|420](photo.png)
```

The parts after the file name are `[alignment] | [caption] | [width]`, each optional. Alignment is `left`, `center`, `right`, `wrap-left` or `wrap-right`. The width is Obsidian's standard size syntax, so images keep their size even without the plugin. A caption that is itself a number or an alignment word gets an empty part next to it (`![[photo.png|2024|]]`), so it isn't read as the width. Inside a table the parts are separated by `\|`. Only the plugin's settings are saved in its `data.json`.

## Commands

- View images in current note
- Check image links in this note
- For the image at the cursor (shown when the cursor is on an image line; set hotkeys for them in Obsidian's settings): edit the image · set its size · align left / center / right · edit its caption

## Settings

- Language (same as Obsidian, or any of the 10 above)
- **Resizing and toolbar**: resize handles · hover toolbar · snap step · minimum width · double-click to view full size
- **Layout and captions**: default alignment (left or center) · show captions · text wrap horizontal / vertical spacing
- **Online images and image editor**: notice for images that fail to load · upload server for edited online images (PicGo / PicList address) · format, quality and maximum size of edited images

## Limitations

- In Live Preview, captions are not shown for external images (`![](https://…)`), because Obsidian gives them no container. They are shown in Reading view and in PDF exports.
- Text wrap in Live Preview uses floating images inside the editor. Clicking or moving the cursor right next to a wrapped image can be slightly off. Reading view and PDF exports are not affected.
- Other Markdown apps show the alignment and caption words as the image's alt text.
- The image editor works with raster images (PNG, JPEG, WebP, GIF, BMP). Animated GIFs keep only the first frame. SVG images are saved as PNG. Pictures above 100 megapixels (16.7 on phones and tablets) are edited at a smaller size, and the editor says so.
- When the plugin can't tell for certain which link in the note belongs to a picture (for example because another plugin shows the same picture twice), it says so and changes nothing.
- A new edited image is created each time; the previous version stays in your vault or on your image host.

## Installation

**From Community plugins:** Settings → Community plugins → Browse → search "Image Studio" → Install → Enable.

**Manually:** download `main.js`, `manifest.json` and `styles.css` from the latest release into `<vault>/.obsidian/plugins/image-studio/`, then enable the plugin in Settings → Community plugins.

## Development

The source is TypeScript in `src/`, bundled with esbuild:

```
npm install
npm run dev          # rebuild main.js on every change
npm run build        # type-check and build main.js
npm run lint         # the rules of Obsidian's plugin review
npm run lint:review  # the same with the older version of the rules that the review runs
npm test             # unit tests: links, geometry, requests, translations
npm run test:e2e     # the built plugin in a real Chrome, with a stand-in for Obsidian (tests/e2e)
npm run check        # all of the above
npm run bump 1.2.3   # write a new version to every file that has it
```

How it works, from the page to the note and back:

| | |
| --- | --- |
| `main.ts` | what the plugin listens to, in which windows, and who is told |
| `watcher.ts` | hands over exactly the pictures that a change of the page concerns, before the browser draws them |
| `layout.ts`, `decorator.ts` | how a picture sits in its line; alignment, rows and captions |
| `source.ts` | which link in the note belongs to a picture |
| `links.ts` | reads and writes image links; reads a note in one pass, following Markdown's block structure |
| `write.ts` | holds on to a link while the note changes, and edits it through the editor or the vault |
| `overlay.ts`, `pictures.ts`, `dialogs.ts`, `cursor.ts` | toolbar and handles; what they do; size and caption dialogs; commands |
| `editor.ts`, `canvas/` | the image editor: `geometry` and `objects` (pure functions), `history`, `paint` (owns all picture memory), `controls` |
| `edit-image.ts`, `upload.ts`, `request.ts` | loading and encoding; PicGo; requests with time limits and retries |
| `broken.ts`, `link-check.ts` | notices for pictures that fail to load; link check |
| `lightbox.ts`, `settings.ts`, `i18n.ts`, `locales/`, `debug.ts` | viewer, settings, languages (English is the fallback), debug info |

Three rules hold it together: a change by the plugin never wakes the plugin; a link is only written when it is certain which one it is, and the result is read again before it is written; the edited picture exists once in memory, everything done to it is a list of steps.

Publishing a GitHub release builds and attaches `main.js`, `manifest.json` and `styles.css` automatically (`.github/workflows/release.yml`), after the review rules and the unit tests have passed. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Privacy

The plugin collects no data and sends nothing anywhere except as described here. It uses the network only when you ask for it:
- **Editing or copying an online image** downloads that image from its own address.
- **Saving an edited online image** sends the file to the PicGo / PicList server on your computer (default `http://127.0.0.1:36677/upload`), which uploads it to your image host. While uploading, a temporary copy is written to the plugin's folder and deleted afterwards.
- **Check image links** asks each online image's address whether it exists. *Copy debug info* only copies a description of an image's layout to your clipboard when you choose it.

*This plugin is not affiliated with or endorsed by Notion Labs, Inc.*

---

## 中文说明

让 Obsidian 里的图片用起来像 Notion：拖动调整大小、按比例输入尺寸、对齐、文字环绕、图注、多图并排和查看原图。所有设置都写在图片链接里，笔记保持纯 Markdown。界面支持 English、简体中文、繁體中文、日本語、한국어、Español、Français、Deutsch、Русский、Português，默认跟随 Obsidian 的语言，也可以在插件设置里手动选择。

**调整大小**：鼠标悬停在图片上，拖动左右边缘的手柄。居中的图片会两边同时缩放。拖动时显示像素宽度和占行宽的百分比，默认按 10px 吸附，按住 Shift 或 Alt 可 1px 精调；拖动中按 Esc 可取消。Obsidian 自带的右下角缩放同样可用。

**等比例尺寸**：工具栏的尺子按钮打开尺寸设置，宽、高（px）填一个，另一个按原图比例自动计算。也可以一键设为行宽的 25% / 33% / 50% / 75% / 100%，已扣除并排图片之间的间距，所以 2 张 50% 或 3 张 33% 正好排满一行。

**悬浮工具栏**（图片左上角，不遮挡 Obsidian 自带的右上角按钮）：
- 靠左 / 居中 / 靠右：以整个编辑区宽度为准。再点一次当前按钮可取消对齐。
- 靠左 / 靠右 · 文字环绕：图片浮动，后面的文字排在图片旁边，形成图文混排；文字可以从图片所在的同一行开始写。开启时过宽的图片会自动缩到约 45% 行宽。图片与文字之间的水平、垂直间距可在插件设置中调整。
- 图注：显示在图片正下方，按图片宽度居中、换行；点击图注即可修改。图片默认没有图注，文件名、"Untitled" 这类默认替代文字不会被当成图注。
- 编辑图片（铅笔）：裁剪、旋转、标注，见下文。
- 尺寸：上面的等比例尺寸设置。
- 更多（⋯）：查看原图、铺满宽度、原始尺寸、复制图片、复制嵌入链接、在新标签页打开、复制调试信息。

**编辑图片**：点工具栏的铅笔按钮（「更多」菜单里也有）打开编辑器：
- 裁剪（C）：裁剪框一开始是整张图，拖动边框或四角调整，拖动框内可移动，在图片上拖动可重新框选；可固定比例（原比例、1:1、4:3、16:9），或按住 Shift 保持比例。回车确定，Esc 取消。
- 向左 / 向右旋转、水平翻转，裁剪时也可以使用。标注会跟着一起转，之后仍可修改；文字和序号始终保持正向。
- 标注：箭头（A）、方框（R）、椭圆（O）、画笔（P）、半透明的荧光笔（H）、文字（T）、序号 ①②③（N，自动编号）、马赛克（M，用来遮挡信息；可以拖动框选，也可以切换为画笔马赛克自由涂抹，再按一次 M 切换），7 种颜色、3 种粗细。按住 Shift 可画直线、正方形、正圆，箭头按 15° 吸附角度。
- 文字可以多行（Shift+Enter 换行），也可以加底色（粗细旁边的按钮）；使用适合中文、日文、韩文的字体。
- 调整：刚画好的标注保持选中，拖动控制点可调整大小（按住 Shift 保持比例），箭头可拖动两端；方向键微移（按住 Shift 移动 10 步）。选择（V）任意标注可拖动、改颜色、改粗细或按 Delete 删除；双击文字可修改。
- 缩放：Ctrl/Cmd + 滚轮（或触控板双指缩放）、+ / − 按钮，`1` 为 100%，`0` 适应窗口。平移：滚轮、按住空格拖动，或按住鼠标中键拖动。触屏上用双指缩放和平移。
- 复制（Ctrl/Cmd+C）：把编辑后的图片复制到剪贴板，不保存也能直接粘贴到聊天软件。
- 编辑器会记住上次使用的工具、颜色和粗细。
- Ctrl/Cmd+Z 撤销，Ctrl/Cmd+Shift+Z（或 Ctrl+Y）重做，Ctrl/Cmd+S 保存。Esc 先取消当前操作；有未保存的修改时，关闭前会先提示。

保存时不会覆盖原图，而是另存为新图片（文件名为「原名-edit-xxxxx」），并把链接改指向新图片，对齐方式、图注和宽度保持不变：
- **库内图片**：保存在原图旁边。
- **网络图片**（`![](https://…)`，例如放在 GitHub 仓库里的图床）：通过本机运行的 **PicGo** 或 **PicList** 上传，使用你在其中已经配置好的图床，插件不接触你的 Token。需要在 PicGo 中开启 Server（PicGo 设置 → 设置 Server，默认端口 36677；插件设置里的地址只填 `127.0.0.1:36677` 也可以）。指向 GitHub 网页的链接（`github.com/…/blob/…`）会自动改为从 `raw.githubusercontent.com` 下载。上传失败时编辑内容不会丢：可以重试，也可以改为保存到库里。

默认情况下 JPEG、WebP 保存后仍是原格式（图片地址没有扩展名时也一样），其他格式保存为 PNG。在设置中可以选择保存格式（PNG、JPEG、WebP）、JPEG / WebP 质量和最大尺寸（最长边），让上传到图床的文件更小。上传网络图片需要使用桌面版；在手机和平板上，可以把编辑后的图片保存到库里。

**多图并排**：把几张图写在同一行，用空格隔开，例如 `![[a.png|图一|300]] ![[b.png|图二|300]]`。它们会排成一排，每张图下面显示各自的图注；总宽超出时自动等比缩小，仍保持一行。给同一行的图片设置相同的高度即可整齐对齐。

**查看原图**：在「更多」菜单或命令「查看当前笔记中的图片」中打开，包含笔记里的全部图片（包括滚动到屏幕外的）。滚轮（或双指）缩放、双击放大或还原、拖动平移、←/→（或左右滑动）切换、`0` 适应屏幕，按 Esc 或点击图片以外的地方关闭。双击打开可在设置中开启。

**无法显示的图片链接**：网络图片加载失败时，原处会显示提示，包括图片地址以及「重试」「复制地址」「在浏览器中打开」按钮。指向 GitHub 网页的链接（`github.com/…/blob/…`）永远显示不出图片，提示里会提供「改为图片地址」，一键改成图片本身的地址（`raw.githubusercontent.com/…`）。

命令「检查当前笔记的图片链接」会一次检查笔记里的所有图片：GitHub 网页链接、返回错误或不是图片的地址，以及库中不存在的图片；可以一键修复所有 GitHub 网页链接，指向同一网页的普通链接不会被改动。

**命令**：「查看当前笔记中的图片」「检查当前笔记的图片链接」，以及针对光标所在图片的命令（光标在图片所在行时出现，可在 Obsidian 设置里绑定快捷键）：编辑图片、设置尺寸、左对齐 / 居中 / 右对齐、编辑图注。

**适用范围**：实时预览、阅读模式、嵌入的笔记，以及 Obsidian 自带的「导出为 PDF」。夹在文字中间的图片（公式图片、标题里的图标等）不会被改动。`![[图片]]` 和 `![](图片)` 两种写法都支持，表格里的图片链接也可以。

**保存位置**：全部写在图片链接里，例如 `![[photo.png|center|日落时分的海边|420]]`。链接中文件名后依次是「对齐方式 | 图注 | 宽度」，都可以省略；对齐方式可以是 `left`、`center`、`right`、`wrap-left`、`wrap-right`。宽度使用 Obsidian 原生写法，卸载插件后图片仍按这个尺寸显示。图注本身是数字或对齐词时，旁边会多一个空段（`![[photo.png|2024|]]`），避免被当成宽度；表格里各部分之间写作 `\|`。只有插件设置保存在 `data.json` 里。

**已知限制**：
- 实时预览中，外链图片（`![](https://…)`）不显示图注，因为 Obsidian 没有给它们套容器；阅读模式和导出的 PDF 中可以正常显示。
- 实时预览里的文字环绕基于浮动排版，紧挨着环绕图片点击或移动光标时，位置可能略有偏差；阅读模式和 PDF 不受影响。
- 在其他 Markdown 软件里，对齐方式和图注文字会显示为图片的替代文字。
- 图片编辑器支持位图（PNG、JPEG、WebP、GIF、BMP）；动图只保留第一帧，SVG 会保存为 PNG。超过 1 亿像素（手机和平板为 1670 万）的图片会缩小后再编辑，并给出提示。
- 无法确定图片对应笔记里哪个链接时（例如其他插件把同一张图又显示了一遍），插件会提示并且不做任何修改。
- 每次编辑都会生成一张新图片，旧版本仍保留在库或图床中。

插件不收集任何数据，除下面所列以外不向任何地方发送内容。只有在你操作时才会联网：
- **编辑或复制网络图片**：从图片本身的地址下载图片。
- **保存编辑后的网络图片**：把文件发给本机的 PicGo / PicList 服务（默认 `http://127.0.0.1:36677/upload`），由它上传到你的图床。上传期间会在插件文件夹里写一个临时文件，上传后即删除。
- **检查图片链接**：向每个网络图片的地址询问它是否存在。「复制调试信息」只会在你点击时，把图片排版的描述复制到剪贴板。

## ☕ Support Development

If you find this plugin useful and would like to support its development, you can sponsor me via WeChat or Alipay. Any amount is welcome, thank you!

Please also help spread the word by sharing about the plugin on Twitter, Reddit, or any other social media platform you regularly use.

如果这个插件对你有帮助，欢迎通过微信或支付宝赞助支持，金额随意，谢谢！

<p align="center">
  <a href="https://ko-fi.com/pupu31415926" target="_blank">
    <img src="images/31415926.png" width="200" />
  </a>
</p>

<div align="center">
  <table>
    <tr>
      <td align="center">
        <img src="images/wechat-pay.png" alt="Wechat 微信" width="140"><br>
        <b>微信 WeChat</b>
      </td>
      <td align="center">
        <img src="images/alipay.png" alt="Alipay 支付宝" width="140"><br>
        <b>支付宝 Alipay</b>
      </td>
    </tr>
  </table>
</div>



## License

[MIT](LICENSE)
