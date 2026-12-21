# Liquid Glass layer (vendored)

Source: https://liquidglass.onemorethink.dev (v3.4 Beta, `/r/button.json` registry item)
Upstream: https://github.com/bilalgursen/liquid-glass — MIT licensed.

Vendored **verbatim** files (only the standalone glass layer; the kit's
`glass-button.tsx` was not copied because it pulls in `@ui-sdk/react`):

- `engine.ts` — WebGL2 glass renderer
- `dom-snapshot.ts` — paints the DOM backdrop the glass refracts
- `glass-layer.tsx` — `<GlassLayer>` React component + its injected CSS

Our host button is `src/features/chat/components/LiquidGlassIconButton.tsx`
(chat composer send / stop), built on `<GlassLayer material="tinted" />`.
No npm dependencies added. `material="tinted"` reads the host's own
`bg-accent-primary` / `bg-accent-danger` class colour; before the first
WebGL frame (and without WebGL2) the plain host button look is shown.
