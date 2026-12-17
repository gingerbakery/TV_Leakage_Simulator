// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ComponentTreePanel } from '@/features/components'
import { AppProviders } from '@/app/providers'
import { MaterialEditorDialog } from '@/features/materials'
import { SurfacePropertyDialog } from '@/features/materials/surface-property-dialog'
import { compileOpticalProfile } from '@/features/materials/material-catalog'
import { createBitsamProject, parseBitsamProject, serializeBitsamProject } from '@/features/projects/bitsam-project'
import {
  createFaceEmitter,
  RayTracingPanel,
} from '@/features/raytracing'
import { RoiSelectionPanel } from '@/features/roi'
import { TransformEditorDialog } from '@/features/transforms'
import { ViewerWorkspace } from '@/components/layout/viewer-workspace'
import { workspaceStore } from '@/stores'
import { createSceneFixture } from '@/test/scene-fixture'
import { resolveCadFacePick, updateCadFaceSelection } from '@/features/viewer/viewer-selection'
import { buildRayTraceRequest } from '@/features/raytracing/ray-tracing-model'

vi.mock('@/features/viewer', () => ({
  ThreeViewerCanvas: ({
    editingComponentMode,
    onComponentContextMenu,
    onRayObjectContextMenu,
  }: {
    editingComponentMode?: 'material' | 'transform' | null
    onComponentContextMenu?(target: {
      clientX: number
      clientY: number
      componentId: number
      returnFocusElement: HTMLElement
    }): void
    onRayObjectContextMenu?(target: {
      clientX: number
      clientY: number
      id: string
      kind: 'emitter' | 'receiver'
      returnFocusElement: HTMLElement
    }): void
  }) => (
    <canvas
      aria-label="Interactive 3D CAD viewer"
      data-editing-component-mode={editingComponentMode ?? ''}
      onContextMenu={(event) => {
        if (event.shiftKey) {
          onRayObjectContextMenu?.({
            clientX: event.clientX,
            clientY: event.clientY,
            id: 'emitter_001',
            kind: 'emitter',
            returnFocusElement: event.currentTarget,
          })
          return
        }
        onComponentContextMenu?.({
          clientX: event.clientX,
          clientY: event.clientY,
          componentId: 1,
          returnFocusElement: event.currentTarget,
        })
      }}
    />
  ),
}))

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

globalThis.ResizeObserver = ResizeObserverStub

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent
}

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => undefined
  Element.prototype.releasePointerCapture = () => undefined
}

afterEach(() => {
  cleanup()
  workspaceStore.getState().actions.resetWorkspace()
})

describe('Step 07·08 feature editors', () => {
  it('edits face display colors without selecting a face or changing its optical property', () => {
    const scene = createSceneFixture()
    scene.mesh.face_source_ids = [10, 10, 11, 20, 20]
    const actions = workspaceStore.getState().actions
    actions.setComponentColor(1, '#2563eb')
    actions.upsertMaterialAssignment({ assignmentId: 'face', componentId: 1, targetType: 'faces', faceIds: [0, 1],
      baseMaterialId: 'pc_black', surfaceId: 'matte_black_resin', profileId: '', bsdfAssetId: '', enabled: true })
    actions.setActiveRayTraceJobId('completed')
    const original = workspaceStore.getState()
    render(<AppProviders><SurfacePropertyDialog open onOpenChange={vi.fn()} component={scene.components[0]}
      scene={scene} componentName="STEP Solid 1" /></AppProviders>)
    fireEvent.click(screen.getByRole('button', { name: 'Face 1 표시색' }))
    expect(screen.getByLabelText('Face 1 사용자 정의 표시색')).toHaveProperty('value', '#2563eb')
    fireEvent.click(screen.getByRole('button', { name: '표시색 #ef4444' }))
    expect(workspaceStore.getState().faceColorOverrides).toEqual([{ componentId: 1, faceIds: [0, 1], color: '#ef4444' }])
    expect(workspaceStore.getState().selectedFaceIds).toEqual([])
    expect(workspaceStore.getState().materialAssignments).toBe(original.materialAssignments)
    expect(workspaceStore.getState().activeRayTraceJobId).toBe('completed')
    act(() => actions.setComponentColor(1, '#22c55e'))
    expect(screen.getByLabelText('Face 1 사용자 정의 표시색')).toHaveProperty('value', '#ef4444')
    fireEvent.click(screen.getByRole('button', { name: 'Face 2 표시색' }))
    fireEvent.change(screen.getByLabelText('Face 2 사용자 정의 표시색'), { target: { value: '#a855f7' } })
    fireEvent.click(screen.getByRole('button', { name: 'Face 1 표시색' }))
    fireEvent.click(screen.getByRole('button', { name: 'Face 1 부품 기본색으로 되돌리기' }))
    expect(screen.getByLabelText('Face 1 사용자 정의 표시색')).toHaveProperty('value', '#22c55e')
    expect(workspaceStore.getState().faceColorOverrides).toEqual([{ componentId: 1, faceIds: [2], color: '#a855f7' }])
    fireEvent.click(screen.getByLabelText('Select Face 2'))
    fireEvent.click(screen.getByRole('button', { name: 'Apply to selected faces' }))
    fireEvent.click(screen.getByRole('button', { name: 'Use part default' }))
    expect(workspaceStore.getState().faceColorOverrides).toEqual([{ componentId: 1, faceIds: [2], color: '#a855f7' }])
  })
  it('opens component Surface Property without clearing the selected face', () => {
    const actions = workspaceStore.getState().actions
    actions.setFaceSelection([0, 1], [1])
    const onEditMaterial = vi.fn()
    render(<ComponentTreePanel scene={createSceneFixture()} onEditMaterial={onEditMaterial} onEditTransform={vi.fn()} onDelete={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Surface property for STEP Solid 1' }))
    expect(onEditMaterial).toHaveBeenCalledWith(expect.objectContaining({ componentId: 1, surfaceOnly: true }))
    expect(workspaceStore.getState().selectedFaceIds).toEqual([0, 1])
    expect(workspaceStore.getState().selectionKind).toBe('faces')
  })

  it('keeps face context when choosing Surface Property from the viewer menu', async () => {
    const actions = workspaceStore.getState().actions
    actions.setFaceSelection([0, 1], [1])
    const onEditMaterial = vi.fn()
    render(<ViewerWorkspace scene={createSceneFixture()} onEditMaterial={onEditMaterial} />)
    fireEvent.contextMenu(await screen.findByLabelText('Interactive 3D CAD viewer'), { clientX: 500, clientY: 300 })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Surface Property · 선택 면' }))
    expect(onEditMaterial).toHaveBeenCalledWith(expect.objectContaining({ componentId: 1, surfaceOnly: true }))
    expect(workspaceStore.getState().selectedFaceIds).toEqual([0, 1])
  })

  it('assigns separate CAD surfaces and round-trips their properties through BITSAM and the optical request', () => {
    const scene = createSceneFixture()
    scene.mesh.face_source_ids = [10, 10, 11, 20, 20]
    const actions = workspaceStore.getState().actions
    actions.setActiveCad({ path: 'test.step', displayName: 'test.step' })
    actions.setFaceSelection([0], [1])
    render(<AppProviders><SurfacePropertyDialog open onOpenChange={vi.fn()} component={scene.components[0]}
      scene={scene} componentName="STEP Solid 1" /></AppProviders>)
    expect(screen.queryByRole('button', { name: 'Apply to part' })).toBeNull()
    expect(screen.getAllByRole('checkbox', { name: /Select Face/ })).toHaveLength(2)
    fireEvent.change(screen.getByLabelText('Face surface property'), { target: { value: 'semi_gloss_black_resin' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply to selected faces' }))
    expect(workspaceStore.getState().materialAssignments[0].faceIds).toEqual([0, 1])
    act(() => actions.setFaceSelection([2], [1]))
    const select = screen.getByLabelText('Face surface property') as HTMLSelectElement
    const different = [...select.options].find((option) => option.value !== 'semi_gloss_black_resin')!.value
    fireEvent.change(select, { target: { value: different } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply to selected faces' }))
    const assignments = workspaceStore.getState().materialAssignments
    expect(assignments.map((item) => item.faceIds)).toEqual([[0, 1], [2]])
    act(() => actions.upsertMaterialAssignment({ assignmentId: 'part', componentId: 1, targetType: 'part', faceIds: [],
      baseMaterialId: 'pc_gray', surfaceId: 'semi_gloss_black_resin', profileId: '', bsdfAssetId: '', enabled: true }))
    const restored = parseBitsamProject(serializeBitsamProject(createBitsamProject(scene, workspaceStore.getState())))
    const state = workspaceStore.getState()
    const request = buildRayTraceRequest({ scene, projectName: 'face properties', emitters: [], receivers: [],
      materialAssignments: restored.workspace.materialAssignments, transformRules: [], excludedComponentIds: [], deletedComponentIds: [], roiScopes: [], config: state.rayTraceConfig })
    expect(request.optical_assignments.filter((item) => item.target_type === 'faces').map((item) => item.face_indices)).toEqual([[0, 1], [2]])
    expect(request.optical_profiles.find((item) => item.profile_id.includes(assignments[0].assignmentId))?.reflectance)
      .toBeCloseTo(compileOpticalProfile('pc_gray', 'semi_gloss_black_resin').reflectance)
    fireEvent.click(screen.getByRole('button', { name: 'Use part default' }))
    expect(workspaceStore.getState().materialAssignments.filter((item) => item.targetType === 'faces').map((item) => item.faceIds)).toEqual([[0, 1]])
  })

  it('reassigns a subset without leaving hidden conflicting face overrides', () => {
    const actions = workspaceStore.getState().actions
    const assignment = { assignmentId: 'old', componentId: 1, targetType: 'faces' as const, faceIds: [0, 1, 2], baseMaterialId: 'pc_black',
      surfaceId: 'semi_gloss_black_resin', profileId: '', bsdfAssetId: '', enabled: true }
    actions.upsertMaterialAssignment(assignment)
    actions.upsertMaterialAssignment({ ...assignment, assignmentId: 'new', faceIds: [2] })
    expect(workspaceStore.getState().materialAssignments.map((item) => item.faceIds)).toEqual([[0, 1], [2]])
    actions.removeMaterialAssignment('new')
    expect(workspaceStore.getState().materialAssignments.map((item) => item.faceIds)).toEqual([[0, 1]])
  })

  it('lists original CAD faces while disabling faces outside the active ROI', () => {
    const scene = createSceneFixture()
    scene.mesh.face_source_ids = [10, 10, 11, 20, 20]
    const actions = workspaceStore.getState().actions
    actions.addRoiScope({ source: 'box', view: 'coordinate',
      clipBox: { plane: 'xyz', xMin: 0, xMax: 40, yMin: 0, yMax: 40, zMin: -1, zMax: 20 },
      components: [{ componentId: 1, componentName: 'STEP Solid 1', faceIds: [0], areaMm2: 100,
        bboxMin: { x: 0, y: 0, z: 0 }, bboxMax: { x: 40, y: 40, z: 20 } }],
    })
    render(<AppProviders><SurfacePropertyDialog open onOpenChange={vi.fn()} component={scene.components[0]}
      scene={scene} componentName="STEP Solid 1" /></AppProviders>)
    expect(screen.getByLabelText('Select Face 2')).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: 'Face 2 표시색' })).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: 'Face 1 표시색' }))
    fireEvent.click(screen.getByRole('button', { name: '표시색 #ef4444' }))
    expect(workspaceStore.getState().faceColorOverrides).toEqual([{ componentId: 1, faceIds: [0, 1], color: '#ef4444' }])
    fireEvent.click(screen.getByLabelText('Select Face 1'))
    expect(workspaceStore.getState().selectedFaceIds).toEqual([0])
    fireEvent.change(screen.getByLabelText('Optical settings mode'), { target: { value: 'preset' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply to selected faces' }))
    expect(workspaceStore.getState().materialAssignments[0].faceIds).toEqual([0, 1])
  })
  it('renders ScenePayload components in the Viewer state bridge', async () => {
    render(<ViewerWorkspace scene={createSceneFixture()} />)

    expect(
      await screen.findByLabelText('Interactive 3D CAD viewer'),
    ).not.toBeNull()
    const axisSize = screen.getByRole('slider', {
      name: 'Axis size',
    })
    expect(axisSize).toHaveProperty('value', '50')
    expect(axisSize).toHaveProperty('max', '100')
    fireEvent.change(axisSize, { target: { value: '100' } })
    expect(axisSize).toHaveProperty('value', '100')
    expect(screen.getByText('100%')).not.toBeNull()

    act(() => {
      workspaceStore.getState().actions.setSelectedComponentIds([1])
      workspaceStore.getState().actions.setSelectedFaceIds([0])
    })

    expect(screen.getByText('CAD Face · 1')).not.toBeNull()
    expect(
      screen.getByText('Part · STEP Solid 1'),
    ).not.toBeNull()
    expect(
      screen.getByText('2 visible · 1 component'),
    ).not.toBeNull()
  })

  it('labels hatched ROI sections and identifies a clicked cap without selecting a CAD face', () => {
    render(<ViewerWorkspace scene={createSceneFixture()} />)
    expect(screen.queryByText('빗금 · ROI 절단면')).toBeNull()
    act(() => {
      workspaceStore.getState().actions.addRoiScope({
        label: 'section',
        source: 'box',
        view: 'front_xy',
        clipBox: { xMin: 10, xMax: 40, yMin: 10, yMax: 40, zMin: -1, zMax: 1 },
        components: [{
          componentId: 1,
          componentName: 'STEP Solid 1',
          faceIds: [0, 1],
          areaMm2: 10,
          bboxMin: { x: 10, y: 10, z: -1 },
          bboxMax: { x: 40, y: 40, z: 1 },
        }],
      })
    })
    expect(screen.getByText('빗금 · ROI 절단면')).not.toBeNull()
    act(() => workspaceStore.getState().actions.setRoiCapSelection())
    expect(screen.getByText('ROI 절단면 · 표시 전용')).not.toBeNull()
    expect(screen.queryByText(/CAD Face ·/)).toBeNull()
    act(() => workspaceStore.getState().actions.setFaceSelection([0, 1], [1]))
    expect(screen.getByText('빗금 · ROI 절단면')).not.toBeNull()
    act(() => workspaceStore.getState().actions.setRoiBoxSelectionArmed(true))
    expect(screen.queryByText('빗금 · ROI 절단면')).toBeNull()
    expect(screen.queryByText('ROI 절단면 · 표시 전용')).toBeNull()
  })

  it('shows the active component editor target in the Viewer', async () => {
    render(
      <ViewerWorkspace
        scene={createSceneFixture()}
        editingComponentId={1}
        editingComponentMode="transform"
      />,
    )

    expect(
      await screen.findByText('Transform target · STEP Solid 1'),
    ).not.toBeNull()
    expect(
      screen
        .getByLabelText('Interactive 3D CAD viewer')
        .getAttribute('data-editing-component-mode'),
    ).toBe('transform')
  })

  it('restores component actions on the Viewer context menu', async () => {
    const onEditMaterial = vi.fn()
    render(
      <ViewerWorkspace
        scene={createSceneFixture()}
        onEditMaterial={onEditMaterial}
      />,
    )
    const viewer = await screen.findByLabelText(
      'Interactive 3D CAD viewer',
    )

    fireEvent.contextMenu(viewer)
    expect(await screen.findByText('STEP Solid 1')).not.toBeNull()
    fireEvent.click(
      screen.getByRole('menuitem', { name: /Traceability Off/ }),
    )
    expect(workspaceStore.getState().excludedComponentIds).toEqual([1])

    fireEvent.contextMenu(viewer)
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Display Color…' }),
    )
    expect(
      screen.getByRole('group', { name: 'STEP Solid 1 색상 선택' }),
    ).not.toBeNull()
    fireEvent.click(
      screen.getByRole('button', { name: '표시색 #14b8a6' }),
    )
    expect(workspaceStore.getState().componentColorOverrides).toEqual({
      1: '#14b8a6',
    })

    fireEvent.contextMenu(viewer)
    fireEvent.click(
      await screen.findByRole('menuitem', { name: /Material/ }),
    )
    expect(onEditMaterial).toHaveBeenCalledWith({
      componentId: 1,
      returnFocusElement: viewer,
    })
    expect(workspaceStore.getState().selectedComponentIds).toEqual([1])
  })

  it('opens Emitter settings from the Viewer context menu', async () => {
    const onEditRayObject = vi.fn()
    act(() => {
      workspaceStore.getState().actions.upsertEmitter({
        ...createFaceEmitter('emitter_001', [0]),
        ray_count: 2500,
      })
    })
    render(
      <ViewerWorkspace
        scene={createSceneFixture()}
        onEditRayObject={onEditRayObject}
      />,
    )
    const viewer = await screen.findByLabelText(
      'Interactive 3D CAD viewer',
    )

    fireEvent.contextMenu(viewer, { shiftKey: true })
    expect(
      await screen.findByRole('menu', {
        name: 'Emitter actions for Emitter 1',
      }),
    ).not.toBeNull()
    fireEvent.click(
      screen.getByRole('menuitem', { name: 'Edit settings' }),
    )

    expect(onEditRayObject).toHaveBeenCalledWith({
      id: 'emitter_001',
      kind: 'emitter',
    })
  })

  it('adds and activates a coordinate ROI scope', () => {
    render(
      <AppProviders>
        <RoiSelectionPanel scene={createSceneFixture()} />
      </AppProviders>,
    )

    expect(screen.queryByRole('button', { name: '좌표로 ROI 추가' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '좌표 생성 펼치기' }))
    fireEvent.change(screen.getByLabelText('ROI 이름'), {
      target: { value: 'rear-point' },
    })
    fireEvent.change(screen.getByLabelText('ROI X1 coordinate'), {
      target: { value: '5' },
    })
    fireEvent.change(screen.getByLabelText('ROI Y1 coordinate'), {
      target: { value: '5' },
    })
    fireEvent.change(screen.getByLabelText('ROI Z1 coordinate'), {
      target: { value: '11' },
    })
    fireEvent.change(screen.getByLabelText('ROI X2 coordinate'), {
      target: { value: '55' },
    })
    fireEvent.change(screen.getByLabelText('ROI Y2 coordinate'), {
      target: { value: '55' },
    })
    fireEvent.change(screen.getByLabelText('ROI Z2 coordinate'), {
      target: { value: '20' },
    })
    fireEvent.click(
      screen.getByRole('button', { name: '좌표로 ROI 추가' }),
    )

    expect(screen.getByText('rear-point')).not.toBeNull()
    expect(workspaceStore.getState().roiScopes).toEqual([
      expect.objectContaining({
        scopeId: 'rear-point',
        source: 'box',
        active: true,
        clipBox: {
          plane: 'xyz',
          xMin: 5,
          xMax: 55,
          yMin: 5,
          yMax: 55,
          zMin: 11,
          zMax: 20,
        },
        components: [
          expect.objectContaining({
            componentId: 2,
            faceIds: [3, 4],
          }),
        ],
      }),
    ])

    fireEvent.click(screen.getByLabelText('rear-point 활성화'))
    expect(workspaceStore.getState().roiScopes[0].active).toBe(false)
  })

  it('shows reusable XYZ bounds instead of ROI area values', () => {
    act(() => {
      workspaceStore.getState().actions.addRoiScope({
        label: 'ROI 1-1',
        source: 'box',
        view: 'front_xy',
        clipBox: {
          xMin: -12.3456,
          xMax: 30,
          yMin: 2.5,
          yMax: 18.75,
          zMin: -4,
          zMax: 6.125,
        },
        components: [
          {
            componentId: 1,
            componentName: 'STEP Solid 1',
            faceIds: [0],
            areaMm2: 1800,
            bboxMin: { x: -12.3456, y: 2.5, z: -4 },
            bboxMax: { x: 30, y: 18.75, z: 6.125 },
          },
        ],
      })
    })

    render(
      <AppProviders>
        <RoiSelectionPanel scene={createSceneFixture()} />
      </AppProviders>,
    )

    expect(screen.queryByRole('button', { name: 'ROI 1-1 ROI 좌표 복사' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'ROI 1-1 좌표 (mm) 펼치기' }))
    expect(screen.getByLabelText('ROI 1-1 X1')).toHaveProperty(
      'value',
      '-12.346',
    )
    expect(screen.getByLabelText('ROI 1-1 Z2')).toHaveProperty(
      'value',
      '6.125',
    )
    expect(
      screen.getByRole('button', { name: 'ROI 1-1 ROI 좌표 복사' }),
    ).not.toBeNull()
    expect(screen.queryByText('1,800 mm²')).toBeNull()
    expect(screen.queryByText('STEP Solid 1')).toBeNull()
  })

  it('pastes copied ROI corner coordinates into both coordinate rows', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi.fn().mockResolvedValue(
          '(X1, Y1, Z1)=(-12.346, 2.5, -4), (X2, Y2, Z2)=(30, 18.75, 6.125)',
        ),
      },
    })
    render(
      <AppProviders>
        <RoiSelectionPanel scene={createSceneFixture()} />
      </AppProviders>,
    )

    fireEvent.click(screen.getByRole('button', { name: '좌표 생성 펼치기' }))
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'ROI 좌표 붙여넣기' }),
      )
    })

    expect(screen.getByLabelText('ROI X1 coordinate')).toHaveProperty(
      'value',
      '-12.346',
    )
    expect(screen.getByLabelText('ROI Z2 coordinate')).toHaveProperty(
      'value',
      '6.125',
    )
  })

  it('shows ROI explanations from title help tooltips', async () => {
    render(
      <AppProviders>
        <RoiSelectionPanel scene={createSceneFixture()} />
      </AppProviders>,
    )

    const boxHelp = screen.getByRole('button', {
      name: '박스 드래그 도움말',
    })
    expect(
      screen.getByRole('button', { name: 'ROI 목록 도움말' }),
    ).not.toBeNull()
    expect(
      screen.queryByText(/보이는 컴포넌트만 대상으로/),
    ).toBeNull()

    fireEvent.focus(boxHelp)

    expect((await screen.findByRole('tooltip')).textContent).toContain(
      '보이는 컴포넌트만 대상으로',
    )
  })

  it('connects component selection, visibility, traceability, and rename to Zustand', () => {
    const scene = createSceneFixture()
    render(
      <ComponentTreePanel
        scene={scene}
        onEditMaterial={vi.fn()}
        onEditTransform={vi.fn()}
        onDelete={vi.fn()}
      />,
    )

    fireEvent.click(
      screen.getByRole('button', { name: 'Select STEP Solid 1' }),
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Hide STEP Solid 1' }),
    )
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Traceability ON for STEP Solid 1',
      }),
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Rename STEP Solid 1' }),
    )
    const nameInput = screen.getByRole('textbox', {
      name: 'Component name',
    })
    fireEvent.change(nameInput, { target: { value: 'Cover Deco' } })
    fireEvent.keyDown(nameInput, { key: 'Enter' })

    expect(workspaceStore.getState()).toMatchObject({
      selectedComponentIds: [1],
      hiddenComponentIds: [1],
      excludedComponentIds: [1],
      componentNameOverrides: { 1: 'Cover Deco' },
    })
    expect(
      screen.getByRole('button', { name: 'Select Cover Deco' }),
    ).not.toBeNull()

    fireEvent.click(
      screen.getByRole('button', { name: 'Material for Cover Deco' }),
    )
    expect(workspaceStore.getState().selectedComponentIds).toEqual([1])
    expect(workspaceStore.getState().selectedFaceIds).toEqual([])
    expect(workspaceStore.getState().hiddenComponentIds).toEqual([])
  })

  it('opens a compact component color palette without a heading', () => {
    render(
      <ComponentTreePanel
        scene={createSceneFixture()}
        onEditMaterial={vi.fn()}
        onEditTransform={vi.fn()}
        onDelete={vi.fn()}
      />,
    )

    fireEvent.click(
      screen.getByRole('button', {
        name: 'STEP Solid 1 표시색 선택',
      }),
    )

    const palette = screen.getByRole('group', {
      name: 'STEP Solid 1 색상 선택',
    })
    expect(palette.style.width).toBe('11.25rem')
    expect(palette.style.maxWidth).toBe('none')
    expect(screen.queryByText('표시색 팔레트')).toBeNull()
    expect(
      palette.querySelectorAll('button[aria-label^="표시색 #"]'),
    ).toHaveLength(12)
    expect(
      screen.getByRole('button', {
        name: 'STEP Solid 1 CAD 원본색으로 되돌리기',
      }),
    ).not.toBeNull()
    expect(
      screen.getByLabelText('STEP Solid 1 사용자 정의 표시색'),
    ).not.toBeNull()

    fireEvent.click(
      screen.getByRole('button', { name: '표시색 #14b8a6' }),
    )
    expect(workspaceStore.getState().componentColorOverrides).toEqual({
      1: '#14b8a6',
    })

    fireEvent.click(
      screen.getByRole('button', {
        name: 'STEP Solid 2 표시색 선택',
      }),
    )
    expect(
      screen.getByLabelText('STEP Solid 2 사용자 정의 표시색'),
    ).toHaveProperty('value', '#526b7a')
  })

  it('shows only active ROI component subsets in the component tree', () => {
    const scene = createSceneFixture()
    act(() => {
      workspaceStore.getState().actions.addRoiScope({
        label: 'cover-only',
        source: 'box',
        view: 'front_xy',
        clipBox: { xMin: 0, xMax: 30, yMin: 0, yMax: 30 },
        components: [
          {
            componentId: 1,
            componentName: 'STEP Solid 1',
            faceIds: [0],
            areaMm2: 1800,
            bboxMin: { x: 0, y: 0, z: 0 },
            bboxMax: { x: 30, y: 30, z: 10 },
          },
        ],
      })
    })

    render(
      <ComponentTreePanel
        scene={scene}
        onEditMaterial={vi.fn()}
        onEditTransform={vi.fn()}
        onDelete={vi.fn()}
      />,
    )

    expect(screen.getByText('1 components')).not.toBeNull()
    expect(screen.getByText('1,800 mm²')).not.toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Select STEP Solid 2' }),
    ).toBeNull()
  })

  it('shows the active ROI subset in Transform and Material editors', () => {
    const component = createSceneFixture().components[0]
    act(() => {
      workspaceStore.getState().actions.addRoiScope({
        label: 'cover-only',
        source: 'box',
        view: 'front_xy',
        clipBox: { xMin: 0, xMax: 30, yMin: 0, yMax: 30 },
        components: [
          {
            componentId: 1,
            componentName: 'STEP Solid 1',
            faceIds: [0],
            areaMm2: 1800,
            bboxMin: { x: 0, y: 0, z: 0 },
            bboxMax: { x: 30, y: 30, z: 10 },
          },
        ],
      })
    })

    const transformView = render(
      <AppProviders>
        <TransformEditorDialog
          open
          onOpenChange={vi.fn()}
          component={component}
          componentName="Cover Deco"
        />
      </AppProviders>,
    )
    expect(
      screen.getByRole('dialog', { name: 'Transform Editor' })
        .textContent,
    ).toContain('ROI')
    transformView.unmount()

    render(
      <AppProviders>
        <MaterialEditorDialog
          open
          onOpenChange={vi.fn()}
          component={component}
          componentName="Cover Deco"
        />
      </AppProviders>,
    )
    expect(
      screen.getByRole('dialog', { name: 'Material Assignment' })
        .textContent,
    ).toContain('ROI')
  })

  it('creates a compiled part material assignment', () => {
    const component = createSceneFixture().components[0]
    const onOpenChange = vi.fn()
    render(
      <AppProviders>
        <MaterialEditorDialog
          open
          onOpenChange={onOpenChange}
          component={component}
          componentName="Cover Deco"
        />
      </AppProviders>,
    )
    expect(
      screen
        .getByRole('dialog', { name: 'Material Assignment' })
        .hasAttribute('data-floating-panel'),
    ).toBe(true)

    fireEvent.change(screen.getByLabelText('Base Material'), {
      target: { value: 'powder_coated_secc_black' },
    })
    const surfacePropertyField = screen.getByLabelText('Surface Property')
    fireEvent.change(surfacePropertyField, {
      target: { value: 'metal_gloss' },
    })
    fireEvent.keyDown(surfacePropertyField, { key: 'Enter' })

    expect(workspaceStore.getState().materialAssignments).toEqual([
      expect.objectContaining({
        assignmentId: 'material-part-1',
        componentId: 1,
        targetType: 'part',
        baseMaterialId: 'powder_coated_secc_black',
        surfaceId: 'metal_gloss',
      }),
    ])
    // Applying the part material keeps the dialog open, since the user may
    // still want to assign face-specific materials in the same session.
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('creates a component transform rule with move and tilt vectors', () => {
    const component = createSceneFixture().components[0]
    const onOpenChange = vi.fn()
    render(
      <AppProviders>
        <TransformEditorDialog
          open
          onOpenChange={onOpenChange}
          component={component}
          componentName="Cover Deco"
        />
      </AppProviders>,
    )
    expect(
      screen
        .getByRole('dialog', { name: 'Transform Editor' })
        .hasAttribute('data-floating-panel'),
    ).toBe(true)

    fireEvent.change(screen.getByRole('spinbutton', { name: 'x' }), {
      target: { value: '2.5' },
    })
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Rx' }), {
      target: { value: '5' },
    })
    fireEvent.keyDown(
      screen.getByRole('spinbutton', { name: 'Rx' }),
      { key: 'Enter' },
    )
    // Numeric Enter commits the field; applying the dialog is explicit.
    fireEvent.click(screen.getByRole('button', { name: 'Apply transform' }))

    expect(workspaceStore.getState().transformRules).toEqual([
      expect.objectContaining({
        ruleId: 'transform-component-1',
        componentId: 1,
        targetType: 'component',
        move: { x: 2.5, y: 0, z: 0 },
        tilt: { x: 5, y: 0, z: 0 },
        pivot: null,
      }),
    ])
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('edits and resets a copied transform whose rule ID belongs to the source component', () => {
    const component = createSceneFixture().components[0]
    workspaceStore.getState().actions.upsertTransformRule({
      ruleId: 'transform-component-20',
      componentId: component.component_id,
      targetType: 'component',
      selectionMethod: 'click',
      faceIds: [],
      move: { x: 1, y: 2, z: 3 },
      tilt: { x: 4, y: 0, z: 0 },
      enabled: true,
    })
    render(
      <AppProviders>
        <TransformEditorDialog open onOpenChange={vi.fn()} component={component} componentName="Cover Deco" />
      </AppProviders>,
    )
    fireEvent.change(screen.getByRole('spinbutton', { name: 'x' }), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply transform' }))
    expect(workspaceStore.getState().transformRules).toMatchObject([
      { ruleId: 'transform-component-20', move: { x: 8, y: 2, z: 3 } },
    ])

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply transform' }))
    expect(workspaceStore.getState().transformRules).toMatchObject([
      { ruleId: 'transform-component-20', move: { x: 0, y: 0, z: 0 }, tilt: { x: 0, y: 0, z: 0 } },
    ])
  })

  it('creates a component transform rule with a custom tilt pivot', () => {
    const component = createSceneFixture().components[0]
    const onOpenChange = vi.fn()
    render(
      <AppProviders>
        <TransformEditorDialog
          open
          onOpenChange={onOpenChange}
          component={component}
          componentName="Cover Deco"
        />
      </AppProviders>,
    )

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom point' }),
    )
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Pivot x' }), {
      target: { value: '10' },
    })
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Pivot y' }), {
      target: { value: '20' },
    })
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Pivot z' }), {
      target: { value: '0' },
    })
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Rz' }), {
      target: { value: '90' },
    })
    fireEvent.click(
      screen.getByRole('button', { name: 'Apply transform' }),
    )

    expect(workspaceStore.getState().transformRules).toEqual([
      expect.objectContaining({
        ruleId: 'transform-component-1',
        componentId: 1,
        tilt: { x: 0, y: 0, z: 90 },
        pivot: { x: 10, y: 20, z: 0 },
      }),
    ])
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('adopts a viewer-picked point as the tilt pivot', () => {
    const component = createSceneFixture().components[0]
    render(
      <AppProviders>
        <TransformEditorDialog
          open
          onOpenChange={() => {}}
          component={component}
          componentName="Cover Deco"
        />
      </AppProviders>,
    )

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom point' }),
    )
    fireEvent.click(
      screen.getByRole('button', { name: '뷰어에서 좌표 선택' }),
    )
    expect(workspaceStore.getState().pivotPickArmed).toBe(true)

    // Simulate what ThreeViewerCanvas does on a real surface click: write
    // the picked point to the store and disarm - the dialog has no direct
    // reference to the viewer, so this is the only channel between them.
    act(() => {
      workspaceStore
        .getState()
        .actions.setPivotPickPoint({ x: 12, y: -4, z: 6 })
      workspaceStore.getState().actions.setPivotPickArmed(false)
    })

    expect(
      (screen.getByRole('spinbutton', { name: 'Pivot x' }) as HTMLInputElement)
        .value,
    ).toBe('12.0')
    expect(
      (screen.getByRole('spinbutton', { name: 'Pivot y' }) as HTMLInputElement)
        .value,
    ).toBe('-4.0')
    expect(
      (screen.getByRole('spinbutton', { name: 'Pivot z' }) as HTMLInputElement)
        .value,
    ).toBe('6.0')
    // The point must be consumed exactly once, not left sitting in the
    // store where a later-opened dialog could pick it up unexpectedly.
    expect(workspaceStore.getState().pivotPickPoint).toBeNull()

    fireEvent.click(
      screen.getByRole('button', { name: 'Apply transform' }),
    )
    expect(workspaceStore.getState().transformRules).toEqual([
      expect.objectContaining({
        ruleId: 'transform-component-1',
        pivot: { x: 12, y: -4, z: 6 },
      }),
    ])
  })

  it('disarms pivot picking when the dialog is closed mid-pick', () => {
    const component = createSceneFixture().components[0]
    const { rerender } = render(
      <AppProviders>
        <TransformEditorDialog
          open
          onOpenChange={() => {}}
          component={component}
          componentName="Cover Deco"
        />
      </AppProviders>,
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Custom point' }),
    )
    fireEvent.click(
      screen.getByRole('button', { name: '뷰어에서 좌표 선택' }),
    )
    expect(workspaceStore.getState().pivotPickArmed).toBe(true)

    rerender(
      <AppProviders>
        <TransformEditorDialog
          open={false}
          onOpenChange={() => {}}
          component={component}
          componentName="Cover Deco"
        />
      </AppProviders>,
    )

    expect(workspaceStore.getState().pivotPickArmed).toBe(false)
  })

  it('hides and shows an Emitter independently of its enabled state', () => {
    const actions = workspaceStore.getState().actions
    actions.upsertEmitter(createFaceEmitter('emitter_001', [0]))
    render(<AppProviders><RayTracingPanel scene={createSceneFixture()} cameraFrame={null} /></AppProviders>)
    fireEvent.click(screen.getByRole('button', { name: 'Hide Emitter 1' }))
    expect(workspaceStore.getState().emitters[0]).toMatchObject({ enabled: true, visible: false })
    expect(screen.getByRole('checkbox', { name: 'Enable Emitter 1' })).toHaveProperty('checked', true)
    fireEvent.click(screen.getByRole('button', { name: 'Show Emitter 1' }))
    expect(workspaceStore.getState().emitters[0]).toMatchObject({ enabled: true, visible: true })
    fireEvent.click(screen.getByRole('button', { name: 'Hide All' }))
    expect(workspaceStore.getState().emitters[0]).toMatchObject({ enabled: true, visible: false })
  })

  it('creates Emitter and Datum Plane Receiver contracts for Step 10', () => {
    render(
      <AppProviders>
        <RayTracingPanel
          scene={createSceneFixture()}
          cameraFrame={{
            target: [10, 20, 30],
            normal: [0, 0, -1],
            uAxis: [1, 0, 0],
            vAxis: [0, -1, 0],
          }}
        />
      </AppProviders>,
    )

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Add Datum Plane Emitter',
      }),
    )
    expect(workspaceStore.getState().placementPreviewEmitter).toEqual(
      expect.objectContaining({
        emitter_type: 'datum_plane',
        center: [30, 30, 10],
      }),
    )
    expect(
      screen
        .getByRole('dialog', { name: 'Datum Plane Emitter' })
        .hasAttribute('data-floating-panel'),
    ).toBe(true)
    expect(screen.getByRole('spinbutton', { name: 'Emitter rays' }))
      .toHaveProperty('value', '100000000')
    fireEvent.change(
      screen.getByRole('spinbutton', { name: 'Emitter rays' }),
      { target: { value: '2500' } },
    )
    fireEvent.change(
      screen.getByRole('spinbutton', { name: 'Emitter center X' }),
      { target: { value: '12.5' } },
    )
    expect(workspaceStore.getState().placementPreviewEmitter?.center).toEqual(
      [12.5, 30, 10],
    )
    fireEvent.keyDown(
      screen.getByRole('spinbutton', { name: 'Emitter center X' }),
      { key: 'Enter' },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add Emitter' }))
    expect(workspaceStore.getState().placementPreviewEmitter).toBeNull()
    expect(
      screen.queryByRole('dialog', { name: 'Datum Plane Emitter' }),
    ).toBeNull()

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Add Datum Plane Receiver',
      }),
    )
    expect(
      screen.queryByRole('button', { name: 'Add Current View Receiver' }),
    ).not.toBeNull()
    expect(workspaceStore.getState().placementPreviewReceiver).toEqual(
      expect.objectContaining({
        placement_mode: 'datum_plane',
        center: [30, 30, 10],
        width_mm: 30,
        height_mm: 30,
      }),
    )
    expect(
      screen
        .getByRole('dialog', { name: 'Datum Plane Receiver' })
        .hasAttribute('data-floating-panel'),
    ).toBe(true)
    expect(
      screen.getByRole('spinbutton', { name: 'Receiver width (mm)' }),
    ).toHaveProperty('value', '30.0')
    expect(
      screen.getByRole('spinbutton', { name: 'Receiver height (mm)' }),
    ).toHaveProperty('value', '30.0')
    fireEvent.change(screen.getByRole('textbox', { name: 'Receiver name' }), {
      target: { value: 'Camera RX' },
    })
    fireEvent.keyDown(
      screen.getByRole('textbox', { name: 'Receiver name' }),
      { key: 'Enter' },
    )
    expect(workspaceStore.getState().placementPreviewReceiver).toBeNull()
    expect(
      screen.queryByRole('dialog', { name: 'Datum Plane Receiver' }),
    ).toBeNull()

    expect(workspaceStore.getState().emitters).toEqual([
      expect.objectContaining({
        emitter_id: 'emitter_001',
        emitter_type: 'datum_plane',
        ray_count: 2500,
      }),
    ])
    expect(workspaceStore.getState().receivers).toEqual([
      expect.objectContaining({
        receiver_id: 'receiver_001',
        display_name: 'Camera RX',
        placement_mode: 'datum_plane',
        center: [30, 30, 10],
        width_mm: 30,
        height_mm: 30,
      }),
    ])

    fireEvent.click(
      screen.getByRole('button', { name: 'Edit Emitter 1' }),
    )
    expect(
      screen.getByRole('dialog', { name: 'Edit Emitter 1' }),
    ).not.toBeNull()
    expect(
      screen.getByRole('spinbutton', { name: 'Emitter rays' }),
    ).toHaveProperty('value', '2500')
    expect(
      screen.getByRole('spinbutton', { name: 'Emitter center X' }),
    ).toHaveProperty('value', '12.5')
    fireEvent.change(
      screen.getByRole('spinbutton', { name: 'Emitter rays' }),
      { target: { value: '3500' } },
    )
    fireEvent.change(
      screen.getByRole('spinbutton', {
        name: 'Emitter width (mm)',
      }),
      { target: { value: '24' } },
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Save Emitter' }),
    )

    fireEvent.click(
      screen.getByRole('button', { name: 'Edit Camera RX' }),
    )
    expect(
      screen.getByRole('dialog', { name: 'Edit Camera RX' }),
    ).not.toBeNull()
    expect(
      screen.getByRole('spinbutton', {
        name: 'Receiver width (mm)',
      }),
    ).toHaveProperty('value', '30.0')
    expect(
      screen.getByRole('spinbutton', {
        name: 'Receiver center X',
      }),
    ).toHaveProperty('value', '30.0')
    expect(
      screen.getByRole('spinbutton', {
        name: 'Receiver tilt Z',
      }),
    ).toHaveProperty('value', '0.0')
    const flipReceivingNormal = screen.getByRole('checkbox', {
      name: 'Flip receiving normal',
    })
    expect(flipReceivingNormal).toHaveProperty('checked', true)
    fireEvent.click(flipReceivingNormal)
    expect(
      workspaceStore.getState().placementPreviewReceiver?.normal_flip,
    ).toBe(false)
    fireEvent.change(
      screen.getByRole('spinbutton', {
        name: 'Receiver width (mm)',
      }),
      { target: { value: '42' } },
    )
    fireEvent.change(
      screen.getByRole('spinbutton', { name: 'Receiver center X' }),
      { target: { value: '14' } },
    )
    fireEvent.change(
      screen.getByRole('spinbutton', { name: 'Receiver tilt Z' }),
      { target: { value: '15' } },
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Save Receiver' }),
    )

    expect(workspaceStore.getState().emitters).toEqual([
      expect.objectContaining({
        emitter_id: 'emitter_001',
        ray_count: 3500,
        width_mm: 24,
      }),
    ])
    expect(workspaceStore.getState().receivers).toEqual([
      expect.objectContaining({
        receiver_id: 'receiver_001',
        placement_mode: 'datum_plane',
        center: [14, 30, 10],
        view_distance_mm: null,
        width_mm: 42,
        position_offset_mm: [0, 0, 0],
        normal_flip: false,
      }),
    ])
    const savedReceiver = workspaceStore.getState().receivers[0]
    expect(savedReceiver.tilt_xyz_deg?.[0]).toBeCloseTo(0)
    expect(savedReceiver.tilt_xyz_deg?.[1]).toBeCloseTo(0)
    expect(savedReceiver.tilt_xyz_deg?.[2]).toBeCloseTo(15)
    expect(savedReceiver.u_axis?.[0]).toBeCloseTo(0.9659, 3)
    expect(savedReceiver.u_axis?.[1]).toBeCloseTo(0.2588, 3)
    expect(
      screen.getByRole('button', { name: 'Run Ray Tracing' }),
    ).toHaveProperty('disabled', false)

  })

  it('keeps the Current View Receiver creation action available', () => {
    render(
      <AppProviders>
        <RayTracingPanel
          scene={createSceneFixture()}
          cameraFrame={{
            target: [10, 20, 30],
            normal: [0, 0, -1],
            uAxis: [1, 0, 0],
            vAxis: [0, -1, 0],
          }}
        />
      </AppProviders>,
    )

    fireEvent.click(
      screen.getByRole('button', { name: 'Add Current View Receiver' }),
    )
    expect(
      screen.getByRole('dialog', { name: 'Current View Receiver' }),
    ).not.toBeNull()
    expect(workspaceStore.getState().placementPreviewReceiver).toEqual(
      expect.objectContaining({
        placement_mode: 'current_view',
        center: [10, 20, 60],
        normal_flip: true,
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add Receiver' }))
    expect(workspaceStore.getState().receivers).toEqual([
      expect.objectContaining({
        placement_mode: 'current_view',
        center: [10, 20, 60],
      }),
    ])
  })

  it('keeps CAD surface selection interactive while configuring an emitter', () => {
    render(
      <AppProviders>
        <RayTracingPanel
          scene={createSceneFixture()}
          cameraFrame={null}
        />
      </AppProviders>,
    )

    act(() => {
      workspaceStore.getState().actions.setSelectedFaceIds([4])
    })
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Add CAD Surface Emitter',
      }),
    )

    const dialog = screen.getByRole('dialog', {
      name: 'CAD Surface Emitter',
    })
    expect(dialog.getAttribute('aria-modal')).toBeNull()
    expect(
      document.querySelector('[data-slot="dialog-overlay"]'),
    ).toBeNull()
    expect(workspaceStore.getState().selectedFaceIds).toEqual([])
    expect(
      workspaceStore.getState().emitterFaceSelectionArmed,
    ).toBe(true)

    act(() => {
      workspaceStore.getState().actions.setSelectedFaceIds([0, 1])
    })
    expect(screen.getByText('Selected faces · CAD 면 2개')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Add Emitter' }))
    expect(workspaceStore.getState().emitters).toEqual([
      expect.objectContaining({
        emitter_id: 'emitter_001',
        emitter_type: 'face',
        face_indices: [0, 1],
      }),
    ])
    expect(
      workspaceStore.getState().emitterFaceSelectionArmed,
    ).toBe(false)
    expect(workspaceStore.getState().selectedFaceIds).toEqual([])

    fireEvent.click(
      screen.getByRole('button', { name: 'Edit Emitter 1' }),
    )
    expect(workspaceStore.getState().selectedFaceIds).toEqual([0, 1])
    expect(
      screen.getByRole('button', {
        name: '뷰어에서 CAD Face 다시 선택',
      }),
    ).not.toBeNull()

    fireEvent.click(
      screen.getByRole('button', {
        name: '뷰어에서 CAD Face 다시 선택',
      }),
    )
    expect(workspaceStore.getState().emitterFaceSelectionArmed).toBe(true)
    // Editing keeps the currently assigned CAD surface highlighted until
    // the user clicks another surface or toggles this one off.
    expect(workspaceStore.getState().selectedFaceIds).toEqual([0, 1])
    expect(
      screen.getByRole('button', { name: 'Save Emitter' }),
    ).toHaveProperty('disabled', false)

    act(() => {
      workspaceStore.getState().actions.setSelectedFaceIds([2])
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save Emitter' }))
    expect(workspaceStore.getState().emitters).toEqual([
      expect.objectContaining({
        emitter_id: 'emitter_001',
        emitter_type: 'face',
        face_indices: [2],
      }),
    ])
  })

  it('creates a compact CAD Body emitter from Viewer component selection', () => {
    render(
      <AppProviders>
        <RayTracingPanel
          scene={createSceneFixture()}
          cameraFrame={null}
        />
      </AppProviders>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Add CAD Body Emitter' }))
    expect(screen.getByRole('dialog', { name: 'CAD Body Emitter' })).not.toBeNull()
    expect(workspaceStore.getState().emitterSelectionTarget).toBe('body')
    expect(workspaceStore.getState().emitterFaceSelectionArmed).toBe(true)

    act(() => {
      workspaceStore.getState().actions.setSelectedComponentIds([1, 2])
    })
    expect(screen.getByText('Selected Body · Component 2개')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add Emitter' }))

    expect(workspaceStore.getState().emitters).toEqual([
      expect.objectContaining({
        emitter_type: 'face',
        face_indices: [],
        source_component_ids: [1, 2],
      }),
    ])
  })

  it('applies an ROI CAD face property to the original CAD face, not its parent part', () => {
    const scene = createSceneFixture()
    scene.mesh.face_source_ids = [10, 10, 11, 20, 20]
    const actions = workspaceStore.getState().actions
    actions.addRoiScope({
      source: 'box',
      view: 'front_xy',
      clipBox: { xMin: 0, xMax: 40, yMin: 0, yMax: 40, zMin: 0, zMax: 20 },
      components: [{
        componentId: 1,
        componentName: 'STEP Solid 1',
        faceIds: [0, 2],
        areaMm2: 100,
        bboxMin: { x: 0, y: 0, z: 0 },
        bboxMax: { x: 40, y: 40, z: 20 },
      }],
    })
    render(
      <AppProviders>
        <MaterialEditorDialog
          open onOpenChange={vi.fn()} scene={scene}
          component={scene.components[0]} componentName="STEP Solid 1"
        />
      </AppProviders>,
    )
    fireEvent.click(screen.getByRole('button', { name: '뷰어에서 CAD Face 선택' }))
    const faceEditor = screen.getByText('새 Surface Property').parentElement!.parentElement!
    const apply = within(faceEditor).getByRole('button', { name: 'Apply' })
    expect(apply).toHaveProperty('disabled', true)
    act(() => {
      const patch = resolveCadFacePick(scene, 1, 0, [0, 2])
      const next = updateCadFaceSelection(scene, [], patch, true)
      actions.setFaceSelection(next.faceIds, next.componentIds)
    })
    fireEvent.click(apply)
    expect(workspaceStore.getState().materialAssignments).toEqual([
      expect.objectContaining({ componentId: 1, targetType: 'faces', faceIds: [0, 1] }),
    ])
    const state = workspaceStore.getState()
    const request = buildRayTraceRequest({
      scene,
      projectName: 'ROI face property regression',
      emitters: [],
      receivers: [],
      materialAssignments: state.materialAssignments,
      transformRules: state.transformRules,
      excludedComponentIds: [],
      deletedComponentIds: [],
      roiScopes: state.roiScopes,
      config: state.rayTraceConfig,
    })
    expect(request.optical_assignments).toEqual([
      expect.objectContaining({ component_id: 1, target_type: 'faces', face_indices: [0, 1] }),
    ])
    expect(request.roi_faces).toEqual([0, 2])
    expect(workspaceStore.getState().selectionKind).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Edit face group 1 surface property' }))
    expect(workspaceStore.getState().selectedFaceIds).toEqual([0, 1])
    expect(workspaceStore.getState().selectionKind).toBe('faces')
  })

  it('applies and saves user-entered optical values', () => {
    const component = createSceneFixture().components[0]
    const surfaceView = render(
      <AppProviders>
        <SurfacePropertyDialog
          open
          onOpenChange={vi.fn()}
          component={component}
          componentName="Cover Deco"
          initialTarget="part"
        />
      </AppProviders>,
    )

    fireEvent.change(screen.getByLabelText('Optical settings mode'), { target: { value: 'custom' } })
    const customReflectance = screen.getByLabelText('Custom Reflectance')
    expect(customReflectance.parentElement?.parentElement?.className).toContain(
      'sm:grid-cols-2',
    )
    fireEvent.change(customReflectance, {
      target: { value: '0.2' },
    })
    expect(screen.getByLabelText('Custom Loss')).toHaveProperty('value', '0.8')
    fireEvent.change(screen.getByLabelText('Custom Specular / Gaussian ratio'), {
      target: { value: '0.35' },
    })
    expect(screen.getByLabelText('Custom Diffuse')).toHaveProperty('value', '0.65')
    fireEvent.click(screen.getByRole('button', { name: 'Apply to part default' }))

    expect(workspaceStore.getState().materialAssignments[0]).toMatchObject({
      opticalOverride: {
        reflectance: 0.2,
        loss: 0.8,
        specularRatio: 0.35,
        diffuseRatio: 0.65,
      },
    })

    surfaceView.unmount()
    render(<AppProviders><MaterialEditorDialog open onOpenChange={vi.fn()} component={component} componentName="Cover Deco" /></AppProviders>)
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Register current material in library',
      }),
    )
    fireEvent.change(screen.getByPlaceholderText('새 소재 이름'), {
      target: { value: 'PC Black measured' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save' }))
    expect(workspaceStore.getState().customOpticalProfiles[0]).toMatchObject({
      name: 'PC Black measured',
      opticalOverride: {
        reflectance: 0.2,
        loss: 0.8,
        specularRatio: 0.35,
        diffuseRatio: 0.65,
      },
    })
  })

  it('updates every emitter ray count from Run options', () => {
    act(() => {
      workspaceStore.getState().actions.upsertEmitter({
        ...createFaceEmitter('emitter_001', [0]),
        ray_count: 2500,
      })
      workspaceStore.getState().actions.upsertEmitter({
        ...createFaceEmitter('emitter_002', [1]),
        ray_count: 5000,
      })
    })

    render(
      <AppProviders>
        <RayTracingPanel
          scene={createSceneFixture()}
          cameraFrame={null}
        />
      </AppProviders>,
    )

    const runOptionsSummary = screen.getByText('Run Options').closest('summary')
    const runOptionsDetails = runOptionsSummary?.closest('details')
    expect(runOptionsDetails?.open).toBe(false)
    fireEvent.click(runOptionsSummary!)
    expect(runOptionsDetails?.open).toBe(true)

    const advancedSummary = screen.getByText('고급 옵션').closest('summary')!
    const advancedDetails = advancedSummary.closest('details')!
    expect(advancedDetails.open).toBe(false)
    expect(screen.getByRole('checkbox', { name: /Blocker/ })).toHaveProperty('checked', true)
    expect(screen.getByRole('spinbutton', { name: 'Max reflections' })).toHaveProperty('value', '50')
    expect(screen.getByRole('spinbutton', { name: 'Max stored' })).toHaveProperty('value', '500')
    fireEvent.click(advancedSummary)
    expect(advancedDetails.open).toBe(true)
    expect(screen.getByRole('combobox', { name: 'Energy threshold basis' }))
      .toHaveProperty('value', 'initial_ray_fraction')
    expect(screen.getByRole('spinbutton', { name: 'Minimum energy (ratio)' }))
      .toHaveProperty('value', '1e-11')
    expect(screen.getByRole('combobox', { name: 'Ray termination mode' }))
      .toHaveProperty('value', 'russian_roulette')
    expect(screen.getByRole('combobox', { name: 'Contribution mode' }))
      .toHaveProperty('value', 'summary')
    expect(screen.getByRole('checkbox', { name: /Auto convergence/ }))
      .toHaveProperty('checked', false)
    const angleReflectance = screen.getByRole('checkbox', {
      name: /Angle-dependent reflectance/,
    })
    expect(advancedDetails.contains(angleReflectance)).toBe(true)
    expect(angleReflectance).toHaveProperty('checked', false)
    fireEvent.click(angleReflectance)
    expect(
      workspaceStore.getState().rayTraceConfig.angle_dependent_reflectance,
    ).toBe(true)

    const computeDeviceSelector = screen.getByRole('group', {
      name: '연산 장치 선택',
    })
    expect(runOptionsDetails?.contains(computeDeviceSelector)).toBe(false)
    expect(
      screen.getByRole('button', { name: 'CPU로 연산' }).getAttribute(
        'aria-pressed',
      ),
    ).toBe('true')

    const runOptionRayCount = screen.getByRole('spinbutton', {
      name: 'Run option emitter rays',
    })
    expect(runOptionRayCount).toHaveProperty('value', '2,500')

    fireEvent.change(runOptionRayCount, {
      target: { value: '6,000' },
    })

    expect(
      workspaceStore
        .getState()
        .emitters.map((emitter) => emitter.ray_count),
    ).toEqual([6000, 6000])
  })
})
