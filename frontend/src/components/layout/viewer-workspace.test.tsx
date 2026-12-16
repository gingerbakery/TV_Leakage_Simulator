// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { workspaceStore } from '@/stores'
import { createRayTraceResultFixture } from '@/test/raytrace-fixture'
import { createSceneFixture } from '@/test/scene-fixture'
import type { ComponentProps } from 'react'
import type { ThreeViewerCanvas } from '@/features/viewer/three-viewer-canvas'

import { ViewerWorkspace } from './viewer-workspace'

vi.mock('@/features/viewer/three-viewer-canvas', () => ({
  ThreeViewerCanvas: ({ highlightedRayTraceResult, rayTraceResult }: ComponentProps<typeof ThreeViewerCanvas>) =>
    <div data-testid="viewer-results" data-regular={rayTraceResult?.run_id} data-highlighted={highlightedRayTraceResult?.run_id} />,
}))

afterEach(() => {
  cleanup()
  workspaceStore.getState().actions.resetWorkspace()
})

describe('ViewerWorkspace display controls', () => {
  it('uses the selected sweep result for highlights while keeping the regular result', async () => {
    const result = createRayTraceResultFixture()
    const sweepResult = { ...result, run_id: 'angle-run' }
    render(<ViewerWorkspace scene={createSceneFixture()} rayTraceResult={result} receiverViewResults={[{ result: sweepResult }]} />)
    const viewer = await screen.findByTestId('viewer-results')
    act(() => workspaceStore.getState().actions.setHighlightedRayPathSelection({
      runId: sweepResult.run_id, pathIndices: [0], label: 'Representative Sequence',
    }))
    expect(viewer.getAttribute('data-highlighted')).toBe(sweepResult.run_id)
    expect(viewer.getAttribute('data-regular')).toBe(result.run_id)
    act(() => workspaceStore.getState().actions.setHighlightedRayPathSelection({
      runId: 'unrelated-run', pathIndices: [0], label: 'Representative Sequence',
    }))
    expect(viewer.getAttribute('data-highlighted')).toBeNull()
  })
  it('keeps the viewer toolbar bounded and wraps camera presets on narrow screens', () => {
    const view = render(<ViewerWorkspace />)
    const toolbar = view.container.querySelector<HTMLElement>(
      '[data-viewer-toolbar]',
    )
    const cameraPresets = screen.getByLabelText('Camera presets')
    const renderModes = screen.getByLabelText('Render modes')

    expect(toolbar?.className).toContain('w-full')
    expect(toolbar?.className).toContain('min-w-0')
    expect(cameraPresets.className).toContain('grid-cols-4')
    expect(cameraPresets.className).toContain('min-[390px]:flex')
    expect(renderModes.className).toContain('max-w-full')
    expect(renderModes.className).toContain('flex-wrap')
    expect(screen.getByRole('button', { name: '-ISO' })).toBeTruthy()
  })

  it('enables surface transparency only for surface render modes', () => {
    render(<ViewerWorkspace />)

    const transparencySlider = screen.getByRole('slider', {
      name: 'Surface transparency',
    }) as HTMLInputElement

    expect(transparencySlider.disabled).toBe(false)
    expect(transparencySlider.value).toBe('0')

    fireEvent.change(transparencySlider, {
      target: { value: '45' },
    })
    expect(transparencySlider.value).toBe('45')

    fireEvent.click(
      screen.getByRole('button', { name: 'Wireframe' }),
    )
    expect(transparencySlider.disabled).toBe(true)

    fireEvent.click(
      screen.getByRole('button', { name: 'Surface' }),
    )
    expect(transparencySlider.disabled).toBe(false)
  })
})
