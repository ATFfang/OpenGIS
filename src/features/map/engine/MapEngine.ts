import { isDeckRenderer } from '@/services/geo/styleNormalization'
/**
 * MapEngine - 封装所有 MapLibre GL JS 实例操作
 *
 * 这是唯一直接操作 MapLibre map 实例的模块。
 * 其他所有模块都通过 mapStore 交互，MapEngine 负责同步 store → map。
 *
 * 职责：
 * - 初始化 / 销毁 MapLibre 地图
 * - 添加 / 移除 / 更新地图上的 source 和 layer
 * - 处理底图切换（vector-style vs raster-tiles）
 * - 视图控制（fit bounds、fly to 等）
 * - 将视图状态变化同步回 store
 *
 * 2026-04-24 改造：把原来 `syncRenderLayers` 里的 switch 彻底拆到
 * `src/features/map/renderers/` 下，每种渲染模式一个独立文件。MapEngine
 * 这里只做：
 *   - source 的新增/更新/移除（vector 类 = geojson，raster 类 = 由
 *     renderer 自己接管 addSource，因为 raster 有 image/tiles 两种 sub-type）
 *   - 统一维护 `managedSourceIds / managedLayerIds` 跟踪集合
 *   - 把 attach/update/remove 分发给 renderer
 */
import maplibregl from 'maplibre-gl'
import type { MapLayerDefinition, BasemapSource, ParsedVectorData } from '@/services/geo'
import { resolveMapSource } from '@/services/geo'
import {
  getRenderer,
  type RendererContext,
  renderLayerId,
  sourceIdFor,
} from '../renderers'
import { deckLayerOwner, DeckLayerManager, type MapHit } from './DeckLayerManager'
import { compileLayerFilter } from '../renderers/styleExpressions'

/** 底图样式重新加载完成后的回调函数 */
export type StyleReloadCallback = () => void

/** 地图初次 load / 销毁状态变化的订阅回调 */
export type ReadyChangeCallback = (ready: boolean) => void

// ─── 类型定义 ──────────────────────────────────────

export interface MapEngineOptions {
  container: HTMLElement
  basemap: BasemapSource
  center: [number, number]
  zoom: number
  bearing: number
  pitch: number
  capture?: { pixelRatio: number; maxCanvasSize: [number, number]; blankBasemap: boolean; glyphs?: string }
  onMoveEnd?: (center: [number, number], zoom: number, bearing: number, pitch: number) => void
}

export interface CameraUpdate {
  center?: [number, number]
  zoom?: number
  bearing?: number
  pitch?: number
  duration?: number
}

const DYNAMIC_SETDATA_FEATURE_LIMIT = 10000

// ─── MapEngine 类 ──────────────────────────────────────

export class MapEngine {
  private map: maplibregl.Map | null = null
  private currentBasemap: BasemapSource | null = null
  private managedSourceIds = new Set<string>()
  private deck?: DeckLayerManager
  private capturing = false
  private layerRanks = new Map<string, number>()
  private managedLayerIds = new Set<string>()
  /** renderLayerId → defId 映射，替代 KNOWN_SUFFIXES 穷举匹配 */
  private renderLayerToDef = new Map<string, string>()
  private onMoveEnd?: MapEngineOptions['onMoveEnd']
  private labelsHidden = false
  private basemapHidden = false
  private moveEndHandler: (() => void) | null = null
  private onStyleReload?: StyleReloadCallback
  private styleReloadGeneration = 0

  /**
   * 地图首个 style.load 是否完成。controller / hook 的挂载需要等这个标志，
   * 但我们不想让 React 组件的 useState 来承载它 —— React.StrictMode 双挂载
   * 时 effect 内闭包捕获的 setState 容易在 cleanup 后失效，导致 mapReady
   * 永远停在 false（用户表现：点了 identify/box-select 按钮，光标变成
   * crosshair，但 controller 根本没挂上、底图照样能拖）
   *
   * 因此 readiness 由 MapEngine 自己持有，并提供 onReady 订阅给 hook 用
   */
  private ready = false
  private readyListeners = new Set<ReadyChangeCallback>()

  /**
   * 注册底图样式重新加载后的回调函数
   * MapView 使用此方法在 setBasemap 后重新同步用户图层
   */
  setOnStyleReload(cb: StyleReloadCallback): void {
    this.onStyleReload = cb
  }

  /**
   * 初始化 MapLibre 地图实例
   */
  init(options: MapEngineOptions): maplibregl.Map {
    if (this.map) {
      this.destroy()
    }

    const style: maplibregl.StyleSpecification | string = options.capture?.blankBasemap
      ? { version: 8, sources: {}, layers: [], ...(options.capture.glyphs && { glyphs: options.capture.glyphs }) }
      : this.buildStyle(options.basemap)

    this.map = new maplibregl.Map({
      container: options.container,
      style,
      center: options.center,
      zoom: options.zoom,
      bearing: options.bearing,
      pitch: options.pitch,
      attributionControl: false,
      // CRITICAL: 需要显式 preserveDrawingBuffer 才能 canvas.toDataURL / toBlob
      // 成功导出整张地图 —— 否则每帧刷新完 buffer 就清了，导出来是黑屏。
      preserveDrawingBuffer: true,
      ...(options.capture && {
        interactive: false,
        trackResize: false,
        fadeDuration: 0,
        pixelRatio: options.capture.pixelRatio,
        maxCanvasSize: options.capture.maxCanvasSize,
      }),
    })

    this.currentBasemap = options.basemap
    this.capturing = !!options.capture
    this.onMoveEnd = options.onMoveEnd

    // 添加控件
    if (!options.capture) {
      this.map.addControl(new maplibregl.ScaleControl({ maxWidth: 120, unit: 'metric' }), 'bottom-left')
    }
    // AttributionControl removed — copyright info is in the basemap source config

    // 在地图移动结束时同步视图状态回调
    this.moveEndHandler = () => {
      if (!this.map || !this.onMoveEnd) return
      const center = this.map.getCenter()
      this.onMoveEnd(
        [center.lng, center.lat],
        this.map.getZoom(),
        this.map.getBearing(),
        this.map.getPitch()
      )
    }
    this.map.on('moveend', this.moveEndHandler)

    // 维护 ready 标志：style 第一次 load 完成后置 true，destroy 时复位
    //
    // 之前用 map.once('load', ...) 注册，但实测在 React.StrictMode 下
    // 这个 once listener 会丢失（推测 maplibre 的 once 实现在某些时序
    // 下会被内部清掉），导致 ready 永远停在 false、identify/box-select
    // 永远挂不上。
    //
    // 改用 map.on('load', ...)，自己判断只翻一次。on listener 在
    // map.remove() 时会随 map 销毁，不存在泄漏。
    const map = this.map
    const onFirstLoad = () => {
      // 防御：destroy 后或换了 map 实例就不要再翻 ready
      if (this.map !== map) return
      this.setReady(true)
    }
    if (map.loaded()) {
      // 极少见，但理论上 init 之后 map 已经 loaded，立即触发
      onFirstLoad()
    } else {
      map.on('load', onFirstLoad)
    }

    return this.map
  }

  /**
   * 销毁地图实例并清理资源
   */
  destroy(): void {
    this.deck?.dispose()
    this.deck = undefined
    this.layerRanks.clear()
    if (this.map) {
      if (this.moveEndHandler) {
        this.map.off('moveend', this.moveEndHandler)
        this.moveEndHandler = null
      }
      this.map.remove()
      this.map = null
    }
    this.managedSourceIds.clear()
    this.managedLayerIds.clear()
    this.renderLayerToDef.clear()
    this.currentBasemap = null
    this.setReady(false)
  }

  /**
   * 当前 map 是否已 init 且首个 style.load 完成。
   * controller 挂载/卸载之外的代码请优先使用 onReady 订阅
   */
  isReady(): boolean {
    return this.ready
  }

  /**
   * 订阅 ready 状态变化。回调用 ready=true 表示可以挂 controller，
   * ready=false 表示 map 已销毁需要拆 controller。
   * 返回 unsubscribe 函数
   *
   * 订阅瞬间会立即用当前状态触发一次回调，避免调用方再写一段
   * "先检查 isReady() 再注册" 的样板
   */
  onReady(cb: ReadyChangeCallback): () => void {
    this.readyListeners.add(cb)
    cb(this.ready)
    return () => {
      this.readyListeners.delete(cb)
    }
  }

  private setReady(value: boolean): void {
    if (this.ready === value) return
    this.ready = value
    for (const cb of this.readyListeners) {
      try {
        cb(value)
      } catch (err) {
        console.error('[MapEngine] onReady listener threw:', err)
      }
    }
  }

  /**
   * 获取原始 MapLibre 地图实例（用于高级用法）
   */
  getMap(): maplibregl.Map | null {
    return this.map
  }

  /**
   * 追踪扩展直接添加的 MapLibre layer，使其受 setBasemapVisible /
   * setLabelsVisible 保护（跳过而不被意外切换可见性）。
   */
  trackExternalLayer(layerId: string): void {
    this.managedLayerIds.add(layerId)
  }

  /**
   * 追踪扩展直接添加的 MapLibre source，保持 managedSourceIds 一致。
   */
  trackExternalSource(sourceId: string): void {
    this.managedSourceIds.add(sourceId)
  }

  /**
   * 移除外部追踪。
   */
  untrackExternalLayer(layerId: string): void {
    this.managedLayerIds.delete(layerId)
  }

  untrackExternalSource(sourceId: string): void {
    this.managedSourceIds.delete(sourceId)
  }

  // ─── 底图可见性 ──────────────────────────────────────

  /**
   * 切换底图显示/隐藏
   * 隐藏时，地图仅显示纯色背景和用户图层
   */
  setBasemapVisible(visible: boolean): void {
    if (!this.map) return
    this.basemapHidden = !visible

    const style = this.map.getStyle()
    if (!style || !style.layers) return

    for (const layer of style.layers) {
      // 跳过用户管理的图层 — 仅切换底图图层
      if (this.managedLayerIds.has(layer.id)) continue

      this.map.setLayoutProperty(
        layer.id,
        'visibility',
        visible ? 'visible' : 'none'
      )
    }
  }

  /**
   * 获取当前底图可见性状态
   */
  getBasemapVisible(): boolean {
    return !this.basemapHidden
  }

  // ─── 标注可见性 ──────────────────────────────────────

  /**
   * 切换底图上文字/符号标注图层的可见性
   * 对于 vector-style 底图：通过 layout 属性隐藏 symbol/label 图层
   * 对于 raster 底图：标注已烘焙到瓦片中，无法单独切换，
   * 因此需要切换到带/不带标注的 vector 底图
   */
  setLabelsVisible(visible: boolean): void {
    if (!this.map) return
    this.labelsHidden = !visible

    // 对于 raster 底图，标注已烘焙到瓦片中 — 无法单独切换
    // 调用方 (MapView) 负责通过 store 切换底图，以便图层重新同步正确工作
    // 这里仅设置标志位；MapView 通过 needsBasemapSwitch 读取它
    if (this.currentBasemap?.type === 'raster-tiles') {
      return
    }

    // 对于有配对无标注变体的 vector-style 底图，
    // 调用方应通过 store 处理底图切换
    // 这里仅做降级处理：直接切换 symbol 图层
    const style = this.map.getStyle()
    if (!style || !style.layers) return

    for (const layer of style.layers) {
      // 跳过用户管理的图层
      if (this.managedLayerIds.has(layer.id)) continue

      // 通过类型或 id 模式检测标注图层
      const isLabelLayer =
        layer.type === 'symbol' ||
        layer.id.includes('label') ||
        layer.id.includes('text') ||
        layer.id.includes('name') ||
        layer.id.includes('place') ||
        layer.id.includes('poi')

      if (isLabelLayer) {
        this.map.setLayoutProperty(
          layer.id,
          'visibility',
          visible ? 'visible' : 'none'
        )
      }
    }
  }

  /**
   * 获取当前标注可见性状态
   */
  getLabelsVisible(): boolean {
    return !this.labelsHidden
  }

  // ─── 底图设置 ──────────────────────────────────────

  /**
   * 切换底图，保留所有用户图层
   */
  setBasemap(basemap: BasemapSource): void {
    if (!this.map) return
    if (this.currentBasemap?.id === basemap.id) return

    const style = this.buildStyle(basemap)
    this.currentBasemap = basemap
    const reloadGeneration = ++this.styleReloadGeneration

    // 保存当前 camera，避免 setStyle 因远程 style JSON 中的
    // center/zoom 字段重置用户视图
    const savedCenter = this.map.getCenter()
    const savedZoom = this.map.getZoom()
    const savedBearing = this.map.getBearing()
    const savedPitch = this.map.getPitch()

    const map = this.map
    let styleReloadHandled = false

    // 样式加载后恢复 camera 并重新添加用户图层。监听必须在 setStyle
    // 之前注册：内联 raster style 可能很快完成加载，先 setStyle 再 once
    // 会错过 style.load，导致用户图层没有重挂。
    const handleStyleReload = () => {
      if (
        styleReloadHandled ||
        this.map !== map ||
        reloadGeneration !== this.styleReloadGeneration
      ) return
      styleReloadHandled = true

      // Defer one frame after style.load. MapLibre has replaced the style at
      // this point, but a frame boundary avoids racing same-tick effects that
      // also respond to theme/label changes.
      const finishReload = () => {
        if (this.map !== map || reloadGeneration !== this.styleReloadGeneration) return

        // 恢复 camera
        this.map?.jumpTo({
          center: savedCenter,
          zoom: savedZoom,
          bearing: savedBearing,
          pitch: savedPitch,
        })

        // setStyle 清掉了所有非底图 source/layer；跟踪集合必须同步清空，
        // 然后由 MapView 重新挂载 store 中的用户图层。
        this.managedSourceIds.clear()
        this.managedLayerIds.clear()
        this.renderLayerToDef.clear()

        // 通知 MapView 将所有用户图层重新同步到新样式。必须先重挂用户层，
        // 再应用底图/标注可见性，否则 setBasemapVisible / setLabelsVisible
        // 在 managedLayerIds 为空时无法正确跳过用户图层。
        try {
          this.onStyleReload?.()
        } catch (err) {
          console.error('[MapEngine] style reload layer resync failed:', err)
        }

        if (this.basemapHidden) {
          this.setBasemapVisible(false)
        }
        if (this.labelsHidden && this.currentBasemap?.type !== 'raster-tiles') {
          this.setLabelsVisible(false)
        }
      }

      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(finishReload)
      } else {
        setTimeout(finishReload, 0)
      }
    }

    map.once('style.load', handleStyleReload)
    map.setStyle(style)

    queueMicrotask(() => {
      if (this.map === map && map.isStyleLoaded()) {
        handleStyleReload()
      }
    })
  }

  /**
   * 为给定的底图构建 MapLibre 样式对象
   */
  private buildStyle(basemap: BasemapSource): maplibregl.StyleSpecification | string {
    if (basemap.type === 'vector-style') {
      // Vector style JSON URL — MapLibre 直接加载
      return basemap.url
    }

    // Raster 瓦片 — 构建带 raster source 的最小样式
    return {
      version: 8,
      sources: {
        'basemap-raster': {
          type: 'raster',
          tiles: [basemap.url],
          tileSize: 256,
          attribution: basemap.attribution || '',
        },
      },
      layers: [
        {
          id: 'basemap-raster-layer',
          type: 'raster',
          source: 'basemap-raster',
          minzoom: 0,
          maxzoom: 19,
        },
      ],
    }
  }

  // ─── 图层管理 ──────────────────────────────────────

  /**
   * 将图层定义同步到地图
   * 分发给对应 renderer 做 attach；vector 数据的 geojson source 由 MapEngine
   * 统一管理（因为多个 renderer 切换时 source 可以复用），raster / cluster
   * 这种特殊 source 则由 renderer 自己在 attach 里创建
   */
  syncLayer(layer: MapLayerDefinition): void {
    if (!this.map) {
      console.warn('[MapEngine] syncLayer called but map is null, layer:', layer.id, layer.name)
      return
    }

    if (isDeckRenderer(layer.style.renderType)) return
    const renderer = getRenderer(layer.style.renderType)
    if (!renderer) {
      console.warn(
        '[MapEngine] syncLayer: no renderer registered for renderType',
        layer.style.renderType,
        'layer:',
        layer.id,
      )
      return
    }

    const ctx = this.buildRendererContext()

    // vector 类 renderer（fill/line/circle/graduated/categorized/extrusion）
    // 共用 geojson source；cluster/raster 的 source 由 renderer 自己管理
    const managesOwnSource = ['cluster', 'raster'].includes(layer.style.renderType)

    if (!managesOwnSource && layer.data.kind === 'vector') {
      this.ensureGeoJSONSource(layer)
    }

    renderer.attach(layer, ctx)
    this.syncLabelLayer(layer)
    this.applyLayerFilter(layer)
  }

  /**
   * 从地图中移除图层
   *
   * 使用渲染器登记的归属移除子层，避免图层 ID 前缀重叠。
   */
  removeMapLayer(layerId: string): void {
    if (!this.map) {
      console.warn('[MapEngine] removeMapLayer called but map is null, layerId:', layerId)
      return
    }

    const sourceId = sourceIdFor(layerId)

    // 移除该 source 的所有渲染图层
    const layerIdsToRemove: string[] = []
    for (const id of this.managedLayerIds) {
      if (this.renderLayerToDef.get(id) === layerId) {
        layerIdsToRemove.push(id)
      }
    }

    for (const id of layerIdsToRemove) {
      if (this.map.getLayer(id)) {
        this.map.removeLayer(id)
      }
      this.managedLayerIds.delete(id)
      this.renderLayerToDef.delete(id)
    }

    // 移除 source
    if (this.map.getSource(sourceId)) {
      this.map.removeSource(sourceId)
    }
    this.managedSourceIds.delete(sourceId)
  }

  /**
   * 仅移除渲染图层，保留 source（用于 renderType 切换时，
   * 避免 source 重新解析导致 match 表达式在数据未就绪时失效）
   */
  removeRenderLayersOnly(layerId: string): void {
    if (!this.map) {
      console.warn('[MapEngine] removeRenderLayersOnly called but map is null, layerId:', layerId)
      return
    }

    const layerIdsToRemove: string[] = []
    for (const id of this.managedLayerIds) {
      if (this.renderLayerToDef.get(id) === layerId) {
        layerIdsToRemove.push(id)
      }
    }

    for (const id of layerIdsToRemove) {
      if (this.map.getLayer(id)) {
        this.map.removeLayer(id)
      }
      this.managedLayerIds.delete(id)
      this.renderLayerToDef.delete(id)
    }
  }

  /**
   * 设置地图中图层的可见性
   */
  setLayerVisibility(layerId: string, visible: boolean): void {
    if (!this.map) return

    for (const id of this.managedLayerIds) {
      if (this.renderLayerToDef.get(id) === layerId) {
        if (this.map.getLayer(id)) {
          this.map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none')
        }
      }
    }
  }

  /**
   * 通过 renderer 更新图层 paint 属性。若 renderType 变化
   * （例如 fill→graduated），MapView 会先 removeMapLayer 再 syncLayer，
   * 不走这个 update 路径
   */
  updateLayerPaint(layer: MapLayerDefinition): void {
    if (!this.map) return
    if (isDeckRenderer(layer.style.renderType)) return
    const renderer = getRenderer(layer.style.renderType)
    if (!renderer) return
    renderer.update(layer, this.buildRendererContext())
    this.syncLabelLayer(layer)
    this.applyLayerFilter(layer)
  }

  private applyLayerFilter(layer: MapLayerDefinition): void {
    if (!this.map) return
    if (layer.style.renderType === 'cluster') return
    if (isDeckRenderer(layer.style.renderType)) return
    const renderer = getRenderer(layer.style.renderType)
    if (!renderer) return
    const compiled = compileLayerFilter(layer.style.filter)
    for (const renderId of renderer.listRenderLayerIds(layer)) {
      if (this.map.getLayer(renderId)) {
        this.map.setFilter(renderId, compiled as any)
      }
    }
    const labelId = renderLayerId(layer.id, 'label')
    if (this.map.getLayer(labelId)) {
      this.map.setFilter(labelId, compiled as any)
    }
  }

  private syncLabelLayer(layer: MapLayerDefinition): void {
    if (!this.map || layer.data.kind !== 'vector') return
    const labelId = renderLayerId(layer.id, 'label')
    const label = layer.style.label
    if (!label?.field) {
      if (this.map.getLayer(labelId)) {
        this.map.removeLayer(labelId)
      }
      this.managedLayerIds.delete(labelId)
      this.renderLayerToDef.delete(labelId)
      return
    }

    const sourceId = sourceIdFor(layer.id)
    const visibility = layer.visible ? 'visible' : 'none'
    const layout = {
      visibility,
      'text-field': ['to-string', ['get', label.field]],
      'text-size': label.fontSize ?? 12,
      'text-anchor': 'center',
      'text-offset': label.offset ?? [0, 0],
      'text-allow-overlap': false,
      'text-ignore-placement': false,
    } as any
    const paint = {
      'text-color': label.color ?? layer.style.color,
      'text-opacity': layer.style.opacity ?? 1,
      ...(label.haloColor ? { 'text-halo-color': label.haloColor } : {}),
      ...(label.haloWidth != null ? { 'text-halo-width': label.haloWidth } : {}),
    } as any

    if (!this.map.getLayer(labelId)) {
      this.map.addLayer({
        id: labelId,
        type: 'symbol',
        source: sourceId,
        layout,
        paint,
      } as any)
      this.managedLayerIds.add(labelId)
      this.renderLayerToDef.set(labelId, layer.id)
      return
    }

    for (const [key, value] of Object.entries(layout)) {
      this.map.setLayoutProperty(labelId, key, value)
    }
    for (const [key, value] of Object.entries(paint)) {
      this.map.setPaintProperty(labelId, key, value)
    }
  }

  /**
   * 重新排序渲染图层。对每个 layer def 取它的 render layer id 列表
   * （通过 renderer.listRenderLayerIds），按 bottom → top 顺序 moveLayer
   *
   * Earlier rendering code relied on hard-coded suffix order（fill/line/stroke/circle）
   * 新版交给 renderer 自己决定顺序：`listRenderLayerIds` 返回的顺序即
   * 从底到顶
   */
  applyLayerOrder(orderedIds: string[]): void {
    if (!this.map) return

    this.layerRanks = new Map(orderedIds.map((id, index) => [id, index]))
    const children = new Map<string, string[]>()
    for (const [renderId, layerId] of this.renderLayerToDef) {
      const ids = children.get(layerId) ?? []
      ids.push(renderId)
      children.set(layerId, ids)
    }
    for (const layerId of orderedIds) {
      const subIds = children.get(layerId) ?? []
      for (const renderId of subIds) {
        if (this.map.getLayer(renderId)) {
          try {
            this.map.moveLayer(renderId) // no beforeId → move to top
          } catch (err) {
            console.warn('[MapEngine] moveLayer failed:', renderId, err)
          }
        }
      }
    }
  }

  prepareDeck(aggregation = false): Promise<void> {
    if (!this.map || !this.ready) return Promise.reject(new Error('Map is not ready'))
    this.deck ??= new DeckLayerManager(this.map)
    return this.deck.prepare(aggregation)
  }

  syncDeckLayers(layers: MapLayerDefinition[]): void {
    void this.syncDeckLayersAsync(layers).catch(error => {
      console.error('[MapEngine] deck.gl render failed', error)
    })
  }

  async syncDeckLayersAsync(layers: MapLayerDefinition[]): Promise<void> {
    const map = this.map
    if (!map || (!this.deck && !layers.some(layer => isDeckRenderer(layer.style.renderType)))) return
    this.deck ??= new DeckLayerManager(map, this.capturing)
    const firstChild = new Map<string, string>()
    for (const [id, owner] of this.renderLayerToDef) {
      if (!firstChild.has(owner) && map.getLayer(id)) firstChild.set(owner, id)
    }
    const anchors = new Map<string, string>()
    let anchor: string | undefined
    for (const layer of [...layers].reverse()) {
      if (isDeckRenderer(layer.style.renderType)) {
        if (anchor) anchors.set(layer.id, anchor)
      } else {
        anchor = firstChild.get(layer.id) ?? anchor
      }
    }
    await this.deck.sync(layers, anchors)
  }

  isDeckReadyForCapture(): boolean {
    return this.deck?.isReadyForCapture() ?? true
  }

  setDeckSelection(selection: { layerId: string; position: [number, number] }[]): void {
    this.deck?.setSelection(selection)
  }

  queryMapHits(geometry: maplibregl.PointLike | [maplibregl.PointLike, maplibregl.PointLike], layers: string[], includeOverlaps = false): MapHit[] {
    const features: MapHit[] = []
    if (layers.length) {
      try {
        features.push(...(this.map?.queryRenderedFeatures(geometry, { layers }) ?? []))
      } catch {
        // The style can be replaced between pointer events.
      }
    }
    try {
      features.push(...(this.deck?.pick(geometry, includeOverlaps ? 3 : 0, includeOverlaps) ?? []))
    } catch {
      // The overlay may still be initializing.
    }
    const rank = (hit: MapHit) => this.layerRanks.get(this.getDefIdFromRenderLayerId(hit.layer.id) ?? '') ?? -1
    return features.sort((a, b) => rank(b) - rank(a))
  }

  // ─── 视图控制 ──────────────────────────────────────

  /**
   * 将地图视图适配到给定的边界范围（带内边距）
   */
  fitBounds(bounds: [number, number, number, number], options?: { padding?: number; animate?: boolean }): void {
    if (!this.map) return

    this.map.fitBounds(
      [
        [bounds[0], bounds[1]], // SW
        [bounds[2], bounds[3]], // NE
      ],
      {
        padding: options?.padding ?? 50,
        animate: options?.animate ?? true,
        maxZoom: 18,
      }
    )
  }

  /**
   * 飞行到指定位置
   */
  flyTo(center: [number, number], zoom?: number, options?: Omit<CameraUpdate, 'center' | 'zoom'>): void {
    if (!this.map) return
    this.map.flyTo({
      center,
      zoom: zoom ?? this.map.getZoom(),
      bearing: options?.bearing ?? this.map.getBearing(),
      pitch: options?.pitch ?? this.map.getPitch(),
      duration: options?.duration,
      essential: true,
    })
  }

  /**
   * Animate camera fields independently. Useful for switching between
   * orthographic 2D and oblique 3D views without changing the current center.
   */
  setCamera(update: CameraUpdate): void {
    if (!this.map) return
    this.map.easeTo({
      center: update.center ?? this.map.getCenter(),
      zoom: update.zoom ?? this.map.getZoom(),
      bearing: update.bearing ?? this.map.getBearing(),
      pitch: update.pitch ?? this.map.getPitch(),
      duration: update.duration,
      essential: true,
    })
  }

  /** Switch to the oblique map camera preset. */
  enterPreset3DMode(duration = 600): void {
    this.setCamera({
      pitch: 60,
      bearing: -25,
      duration,
    })
  }

  /** Return to the canonical top-down 2D camera preset. */
  exitPreset3DMode(duration = 600): void {
    this.setCamera({
      pitch: 0,
      bearing: 0,
      duration,
    })
  }

  /** Toggle the reserved camera preset through one stable future UI entry point. */
  setPreset3DMode(enabled: boolean, duration = 600): void {
    if (enabled) {
      this.enterPreset3DMode(duration)
    } else {
      this.exitPreset3DMode(duration)
    }
  }

  /**
   * Immediately set the camera without animation. Used when restoring a
   * persisted workspace viewport so startup does not visibly fly from default.
   */
  jumpTo(view: { center: [number, number]; zoom: number; bearing: number; pitch: number }): void {
    if (!this.map) return
    this.map.jumpTo({
      center: view.center,
      zoom: view.zoom,
      bearing: view.bearing,
      pitch: view.pitch,
    })
  }

  /**
   * 获取当前地图上由 MapEngine 管理的所有渲染图层 ID
   * IdentifyController 使用此方法获取 `map.queryRenderedFeatures({ layers: [...] })`
   * 的白名单，避免误查底图中的 symbol / POI / water 等图层
   */
  getManagedLayerIds(): string[] {
    return Array.from(this.managedLayerIds)
  }

  /**
   * 从渲染图层 ID 反推它属于哪个 MapLayerDefinition
   * 使用 renderLayerToDef Map 做 O(1) 查找，替代原先的 KNOWN_SUFFIXES 穷举
   * 兜底：若 map 中没有（如热更新过渡期），尝试按 `layer-<defId>-<suffix>`
   * 模式粗解析（取最后一个 `-` 之前的部分）
   */
  getDefIdFromRenderLayerId(renderLayerId: string): string | null {
    const owner = deckLayerOwner(renderLayerId)
    if (owner) return owner
    if (!renderLayerId.startsWith('layer-')) return null
    // 主路径：O(1) Map 查找
    const defId = this.renderLayerToDef.get(renderLayerId)
    if (defId) return defId
    // 兜底：热更新过渡期 renderLayerToDef 尚未构建，尝试粗解析
    const withoutPrefix = renderLayerId.slice('layer-'.length)
    const lastDash = withoutPrefix.lastIndexOf('-')
    if (lastDash > 0) return withoutPrefix.slice(0, lastDash)
    return null
  }



  private buildRendererContext(): RendererContext {
    const map = this.map!
    const self = this
    return {
      map,
      isolated: this.capturing,
      addRenderLayer(spec) {
        map.addLayer(spec as any)
        self.managedLayerIds.add(spec.id)
      },
      registerSourceId(sourceId) {
        self.managedSourceIds.add(sourceId)
      },
      registerRenderLayerId(defId, renderLayerId) {
        self.renderLayerToDef.set(renderLayerId, defId)
      },
    }
  }

  /**
   * 确保 geojson source 存在并同步数据。只对 vector 数据类型有效
   *
   * 注意：若上一次是 cluster renderer（source 带 cluster=true），现在切
   * 回普通 vector renderer，直接复用会继续返回聚合后的 feature。所以
   * vector renderer 发现 source 带 cluster 选项时必须 remove + 重建
   */
  private ensureGeoJSONSource(layer: MapLayerDefinition): void {
    if (!this.map) return
    if (layer.data.kind !== 'vector') return

    const sourceId = sourceIdFor(layer.id)
    const existingSource = this.map.getSource(sourceId) as
      | (maplibregl.GeoJSONSource & {
        _options?: { cluster?: boolean }
        updateData?: (diff: NonNullable<ParsedVectorData['runtimeDiff']>) => maplibregl.GeoJSONSource
      })
      | undefined
    const vectorData = layer.data as ParsedVectorData
    const sourceData = resolveMapSource(vectorData)

    if (existingSource) {
      // MapLibre 的 GeoJSONSource 实例把原始 options 存在 _options 上
      // 如果是 cluster source，vector renderer 不能直接用，要 remove 再重建
      const isCluster = Boolean(existingSource._options?.cluster)
      if (isCluster) {
        this.map.removeSource(sourceId)
        this.managedSourceIds.delete(sourceId)
        this.map.addSource(sourceId, {
          type: 'geojson',
          data: sourceData as any,
          generateId: true,
        })
        this.managedSourceIds.add(sourceId)
        return
      }
      const preferFullSetData = Boolean(layer.meta.dynamic)
        && vectorData.featureCount <= DYNAMIC_SETDATA_FEATURE_LIMIT
      if (
        !preferFullSetData
        && vectorData.runtimeDiff
        && vectorData.runtimeDiffUpdateable
        && typeof existingSource.updateData === 'function'
      ) {
        try {
          existingSource.updateData(vectorData.runtimeDiff)
          return
        } catch (err) {
          console.warn('[MapEngine] GeoJSONSource.updateData failed, falling back to setData:', err)
        }
      }
      existingSource.setData(sourceData as any)
    } else {
      this.map.addSource(sourceId, {
        type: 'geojson',
        data: sourceData as any,
        generateId: true,
      })
      this.managedSourceIds.add(sourceId)
    }
  }

  /**
   * 在渲染模式切换（如 fill → graduated，或 circle → cluster）时，
   * MapView 需要能主动清理 renderer 子层，但保留 source（由 syncLayer
   * 的 ensureGeoJSONSource 负责重用）。单独的 cluster/raster 走 removeMapLayer
   * 全清路径；vector 类之间切换只清子层即可
   *
   * 策略简化：统一走 "先 removeMapLayer 全清（含 source）+ 再 syncLayer"
   * 的路径，代价是 source 会 re-add 一次，但 geojson 很小，可接受
   */
  removeLayerKeepingStore(layerId: string): void {
    this.removeMapLayer(layerId)
  }
}

// ─── 单例导出 ──────────────────────────────────────

export const mapEngine = new MapEngine()
