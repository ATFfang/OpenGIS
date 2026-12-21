import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BoxSelectResultPanel } from './BoxSelectResultPanel'
import { FeatureAttributePanel } from './FeatureAttributePanel'

const point = {
  layerName: 'Selected feature',
  geometryType: 'Point',
  properties: { name: 'Result for the selected point', _internal: 'hidden metadata' },
}

describe('map selection results', () => {
  it('uses compact glass and keeps point attributes and paging available', () => {
    const view = renderToStaticMarkup(
      createElement(FeatureAttributePanel, { features: [point, point], onClose: () => {}, visible: true }),
    )
    expect(view).toContain('map-selection-glass')
    expect(view).toContain('max-w-[340px]')
    expect(view).toContain('scope="row"')
    expect(view).toContain('Result for the selected point')
    expect(view).toContain('1/2')
    expect(view).not.toContain('hidden metadata')
  })

  it('uses the same glass surface and allows the box results to fill the available width', () => {
    const view = renderToStaticMarkup(
      createElement(BoxSelectResultPanel, {
        features: [{
          ...point,
          sourceId: 'source-1',
          renderLayerId: 'layer-1',
          geometry: { type: 'Point', coordinates: [0, 0] },
        }],
        onClose: () => {},
        visible: true,
      }),
    )
    expect(view).toContain('map-selection-glass')
    expect(view).toContain('w-full')
    expect(view).toContain('Selected feature')
    expect(view).toContain('aria-expanded="false"')
  })
})
