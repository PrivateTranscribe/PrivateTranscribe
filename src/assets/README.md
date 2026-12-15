# Assets Directory

App icons and other assets for PrivateTranscribe.

`icon.svg` is the logo. Every other app icon is generated from it, so a new logo is one file:

```
node scripts/generate-icons.js
```

| File                    | Used by                                       |
| ----------------------- | --------------------------------------------- |
| `icon.ico`              | Windows app, installer and tray               |
| `icon.png`              | The app's own pages, the Linux tray, README   |
| `icon.icns`             | macOS app                                     |
| `iconTemplate@3x.png`   | macOS menu bar, black bars that macOS colours |
| `resources/linux/icons` | Linux app, one PNG per size                   |
