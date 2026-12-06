# Brand assets

The files the README and the docs use, and the few an office needs for its bots and its GitHub
page. They are built files. Their sources (the parametric drawing of the mark, the generated
backgrounds, the fonts, and the script that writes every file and size) live in the maintainers'
design workspace, not in this repository, to keep it small; open an issue if you need a size or
colour that isn't here.

<p>
  <img src="mark.svg" alt="the wstack mark" width="64">
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="logo-dark.svg">
    <img src="logo-light.svg" alt="wstack" width="240">
  </picture>
</p>

| File | For |
| --- | --- |
| `readme-header.png` | The banner at the top of the README, 1600 x 500. It carries its own background and has transparent rounded corners, so one file serves GitHub's light and dark themes |
| `logo-light.svg`, `logo-dark.svg` | The wordmark in Ink for light pages and in white for dark ones, behind a `<picture>` that follows the reader's theme |
| `mark.svg` | The w alone, in Violet (works on light and dark) |
| `favicon.svg` | The small-size cut of the mark on a Violet tile |
| `avatar-512.png` | The office bot's avatar and app icon in Discord, and the chart's icon. The mark stays inside a circle crop |
| `social-preview.png` | The repository's social preview, 1280 x 640 (Settings, General, Social preview on GitHub) |

## Colours and type

| Name | Hex | Use |
| --- | --- | --- |
| Ink | `#0a0612` | Dark backgrounds, and the logo on light pages |
| Violet | `#6a2cff` | The brand colour: the mark, the favicon's tile, links and accents |
| Violet light | `#8c5bff` | Highlights, hover states |
| Pink | `#ff4d9d` | Background accent |
| Amber | `#ffb26b` | Background accent |
| White | `#ffffff` | The logo on the background and on dark pages |

The name is always lowercase: wstack. The w is drawn, never typed. "stack" is set in **Aileron
Black** by Sora Sagano (dotcolon), with its corners rounded to match the mark; companion text
uses Aileron Regular or SemiBold. Aileron is released under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (public domain, no attribution
needed). The rounded letters exist only as outlines in the logo files; no font is shipped here.

Keep a margin of half the w's height around the logo, use the mark below 140 px wide and the
favicon below 32 px, and don't recolour, outline or shadow the logo itself.
