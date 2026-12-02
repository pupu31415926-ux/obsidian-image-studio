# Image Studio

Make images in Obsidian feel like images in Notion: drag the edges to resize, set an exact size that keeps proportions, align left, center or right, wrap text around an image, add captions, put images side by side, and view them full size. Everything is saved in the image link, so your notes stay plain Markdown.

让 Obsidian 里的图片拥有 Notion 般的体验：拖动边缘调整大小、按比例输入精确尺寸、靠左 / 居中 / 靠右、文字环绕、图片标题（图注）、多图并排，以及查看原图。所有设置都保存在图片链接里，笔记仍保持纯 Markdown 格式。

Interface languages: English, 简体中文, 繁體中文, 日本語, 한국어, Español, Français, Deutsch, Русский, Português. By default it follows Obsidian's language; you can pick one in the plugin's settings.

[中文说明](#中文说明)

## Features

### Resize
- **Drag the edges**: hover an image and drag the handle on its left or right edge. Centered images grow evenly on both sides, like in Notion. A badge shows the width in pixels and as a percentage of the line. The width snaps to 10 px; hold **Shift** or **Alt** for 1 px steps.
- **Exact size, proportional**: the ruler button opens a size dialog. Type a width *or* a height in px and the other follows the image's aspect ratio. Quick buttons set 25 / 33 / 50 / 75 / 100 % of the line width. They already subtract the gap between side-by-side images, so two images at 50 % or three at 33 % fill a line exactly.
- Obsidian's own corner resize keeps working alongside.

### Hover toolbar
Hover an image to show the toolbar at its top-left corner (Obsidian's own image buttons at the top-right stay free):
- **Align left / center / right** relative to the width of the note. Click the active button again to clear it.
- **Float left / right with text wrap**: the image floats and the following text flows beside it, blog-style. Text can start on the image's own line. Wide images are shrunk to about 45 % of the line when you switch it on.
- **Caption**: shown directly under the image, centered and wrapped to the image's width. Click a caption to edit it. Images have no caption until you add one; plain alt text such as a file name or "Untitled" is never shown as a caption.
- **Size**: the proportional size dialog described above.
- **More (⋯)**: view full size, fit to width, original size, copy image, copy embed, open in a new tab, copy debug info.

### Side by side
Put several images on one line, separated by spaces:

```markdown
![[a.png|Figure 1|300]] ![[b.png|Figure 2|300]]
```

They are laid out in a row, each with its own caption underneath. A row that is too wide shrinks to fit instead of wrapping. Give every image in a row the same height in the size dialog to line them up.

### Full-size viewer
Open it from the ⋯ menu, or with the command *View images in current note*. Scroll to zoom, drag to pan, ← / → to browse the note's images, `0` to fit, Esc to close. Double-click to open can be turned on in settings.

### Works everywhere images are shown
Live Preview, Reading view, embedded notes and Obsidian's **Export to PDF**. Images inside a line of text (formula images, icons in headings) are left untouched. Both `![[image.png]]` and `![](image.png)` links are supported, including links inside Markdown tables.

## What is stored where

Everything is written into the image link itself, in Obsidian's own syntax:

```markdown
![[photo.png|center|Sunset at the beach|420]]
![center|Sunset at the beach|420](photo.png)
```

The parts after the file name are `[alignment] | [caption] | [width]`, each optional. Alignment is `left`, `center`, `right`, `wrap-left` or `wrap-right`. The width is Obsidian's standard size syntax, so images keep their size even without the plugin. Only the plugin's settings are saved in its `data.json`.

## Commands

- View images in current note

## Settings

Language (same as Obsidian, or any of the 10 above) · Resize handles · Hover toolbar · Snap step · Minimum width · Default alignment (left or center) · Show captions · Double-click to view full size

## Limitations

- In Live Preview, captions are not shown for external images (`![](https://…)`), because Obsidian gives them no container. They are shown in Reading view and in PDF exports.
- Text wrap in Live Preview uses floating images inside the editor. Clicking or moving the cursor right next to a wrapped image can be slightly off. Reading view and PDF exports are not affected.
- Other Markdown apps show the alignment and caption words as the image's alt text.

## Installation

**From Community plugins:** Settings → Community plugins → Browse → search "Image Studio" → Install → Enable.

**Manually:** download `main.js`, `manifest.json` and `styles.css` from the latest release into `<vault>/.obsidian/plugins/image-studio/`, then enable the plugin in Settings → Community plugins.

## Development

The source is TypeScript in `src/`, bundled with esbuild:

```
npm install
npm run build   # type-check and build main.js
npm run lint    # the same rules as Obsidian's plugin review
```

- `src/main.ts`: plugin, layout and captions
- `src/overlay.ts`: resize handles and hover toolbar
- `src/source.ts`: finding and rewriting an image's link in the note
- `src/links.ts`: parsing and writing image links
- `src/lightbox.ts`: full-size viewer
- `src/i18n.ts`, `src/locales/`: interface languages (one file per language; English is the fallback)
- `styles.css`: all styling

Publishing a GitHub release builds and attaches `main.js`, `manifest.json` and `styles.css` automatically (`.github/workflows/release.yml`).

## Privacy

The plugin makes no network requests and collects no data. *Copy debug info* only copies a description of an image's layout to your clipboard when you choose it.

*This plugin is not affiliated with or endorsed by Notion Labs, Inc.*

---

## 中文说明

让 Obsidian 里的图片用起来像 Notion：拖动调整大小、按比例输入尺寸、对齐、文字环绕、图注、多图并排和查看原图。所有设置都写在图片链接里，笔记保持纯 Markdown。界面支持 English、简体中文、繁體中文、日本語、한국어、Español、Français、Deutsch、Русский、Português，默认跟随 Obsidian 的语言，也可以在插件设置里手动选择。

**调整大小**：鼠标悬停在图片上，拖动左右边缘的手柄。居中的图片会两边同时缩放。拖动时显示像素宽度和占行宽的百分比，默认按 10px 吸附，按住 Shift 或 Alt 可 1px 精调。Obsidian 自带的右下角缩放同样可用。

**等比例尺寸**：工具栏的尺子按钮打开尺寸设置，宽、高（px）填一个，另一个按原图比例自动计算。也可以一键设为行宽的 25% / 33% / 50% / 75% / 100%，已扣除并排图片之间的间距，所以 2 张 50% 或 3 张 33% 正好排满一行。

**悬浮工具栏**（图片左上角，不遮挡 Obsidian 自带的右上角按钮）：
- 靠左 / 居中 / 靠右：以整个编辑区宽度为准。再点一次当前按钮可取消对齐。
- 靠左 / 靠右 · 文字环绕：图片浮动，后面的文字排在图片旁边，形成图文混排；文字可以从图片所在的同一行开始写。开启时过宽的图片会自动缩到约 45% 行宽。
- 图注：显示在图片正下方，按图片宽度居中、换行；点击图注即可修改。图片默认没有图注，文件名、"Untitled" 这类默认替代文字不会被当成图注。
- 尺寸：上面的等比例尺寸设置。
- 更多（⋯）：查看原图、铺满宽度、原始尺寸、复制图片、复制嵌入链接、在新标签页打开、复制调试信息。

**多图并排**：把几张图写在同一行，用空格隔开，例如 `![[a.png|图一|300]] ![[b.png|图二|300]]`。它们会排成一排，每张图下面显示各自的图注；总宽超出时自动等比缩小，仍保持一行。给同一行的图片设置相同的高度即可整齐对齐。

**查看原图**：在「更多」菜单或命令「查看当前笔记中的图片」中打开。滚轮缩放、拖动平移、←/→ 切换、`0` 适应屏幕、Esc 关闭。双击打开可在设置中开启。

**适用范围**：实时预览、阅读模式、嵌入的笔记，以及 Obsidian 自带的「导出为 PDF」。夹在文字中间的图片（公式图片、标题里的图标等）不会被改动。`![[图片]]` 和 `![](图片)` 两种写法都支持，表格里的图片链接也可以。

**保存位置**：全部写在图片链接里，例如 `![[photo.png|center|日落时分的海边|420]]`。链接中文件名后依次是「对齐方式 | 图注 | 宽度」，都可以省略；对齐方式可以是 `left`、`center`、`right`、`wrap-left`、`wrap-right`。宽度使用 Obsidian 原生写法，卸载插件后图片仍按这个尺寸显示。只有插件设置保存在 `data.json` 里。

**已知限制**：
- 实时预览中，外链图片（`![](https://…)`）不显示图注，因为 Obsidian 没有给它们套容器；阅读模式和导出的 PDF 中可以正常显示。
- 实时预览里的文字环绕基于浮动排版，紧挨着环绕图片点击或移动光标时，位置可能略有偏差；阅读模式和 PDF 不受影响。
- 在其他 Markdown 软件里，对齐方式和图注文字会显示为图片的替代文字。

插件不联网，不收集任何数据。「复制调试信息」只会在你点击时，把图片排版的描述复制到剪贴板。

## ☕ Support Development
If you find this plugin useful and would like to support its development, you can sponsor me via ko-fi, WeChat or Alipay. Any amount is welcome, thank you!

Please also help spread the word by sharing about the plugin on Twitter, Reddit, or any other social media platform you regularly use.

<p align="center">
  <a href="https://ko-fi.com/pupu31415926" target="_blank">
    <img src="https://user-images.githubusercontent.com/14358394/115450238-f39e8100-a21b-11eb-89d0-fa4b82cdbce8.png" width="200" alt="Support me on Ko-fi" />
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
