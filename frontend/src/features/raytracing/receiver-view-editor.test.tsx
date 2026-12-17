// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AppProviders } from '@/app/providers'
import { workspaceStore } from '@/stores'
import { createSceneFixture } from '@/test/scene-fixture'
import { createFaceEmitter } from './ray-tracing-model'
import { createViewAngleReceiver } from './receiver-view'
import { RayTracingPanel } from './ray-tracing-panel'
import { leakPreviewStore } from '@/features/leak-preview/leak-preview-store'

afterEach(() => { cleanup(); workspaceStore.getState().actions.resetWorkspace(); leakPreviewStore.getState().clear() })

it('edits the distance from a fixed Leak Point through zero while retaining angle and sensor size', () => {
  renderPanel()
  const point: [number,number,number] = [30,30,10]
  const original = { ...createViewAngleReceiver('receiver_001', createSceneFixture(), point,
    { axis:'neg_z',horizontal_deg:30,vertical_deg:20,range_deg:0,step_deg:1 },3,[],[0,0,0],'leak_point'),
    reference_mode:'leak_preview_candidate', display_name:'Near point', width_mm:26, height_mm:38,
    observer_reference_path:[point,[30,30,-20]] as [number,number,number][] }
  act(() => workspaceStore.getState().actions.upsertReceiver(original))
  expect(screen.queryByRole('button', { name: '좌표·각도 복사' })).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Edit Near point'}))
  const coordinates = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Receiver 좌표와 Tilt XYZ' })
  expect(coordinates.value).toContain(original.center.map(value => value.toFixed(4)).join(', '))
  fireEvent.click(screen.getByRole('button', { name: '좌표·각도 복사' }))
  expect(coordinates.selectionEnd).toBe(coordinates.value.length)
  expect(screen.getByRole('combobox',{name:'Receiver 거리 기준'})).toHaveProperty('value','leak_point')
  change('Receiver Leak Point 거리',0)
  expect(workspaceStore.getState().placementPreviewReceiver?.center).toEqual(point)
  expect(coordinates.value).toContain('XYZ (mm): 30.0000, 30.0000, 10.0000')
  expect(screen.getByText('0 mm · 검출면과 겹침')).toBeTruthy()
  change('Receiver Leak Point 거리',1)
  fireEvent.click(screen.getByRole('button',{name:'Save Receiver'}))
  const saved = workspaceStore.getState().receivers[0]
  expect(saved).toMatchObject({base_center:point,view_distance_mm:1,view_distance_reference:'leak_point',
    width_mm:26,height_mm:38,view_angles:original.view_angles})
  expect(Math.hypot(...saved.center.map((value,i) => value-point[i]))).toBeCloseTo(1)
})
function change(label: string, value: number) {
  const field=screen.getByRole('spinbutton',{name:label})
  fireEvent.change(field,{target:{value:String(value)}}); fireEvent.blur(field)
}
function renderPanel(run=vi.fn()) {
  workspaceStore.getState().actions.addCadCase({path:'receiver.step',displayName:'Receiver'})
  workspaceStore.getState().actions.upsertEmitter(createFaceEmitter('emitter_001',[0]))
  render(<AppProviders><RayTracingPanel scene={createSceneFixture()} cameraFrame={null} onRunReceiverViewSweep={run} /></AppProviders>)
  return run
}

it('places and edits a view-angle Receiver without a camera or Preview result', () => {
  renderPanel()
  fireEvent.click(screen.getByRole('button',{name:'Add View Angle Receiver'}))
  expect(screen.getByRole('dialog',{name:'시야각 Receiver'})).toBeTruthy()
  expect(workspaceStore.getState().placementPreviewReceiver).toMatchObject({center:[30,30,-3],normal_flip:false,view_angles:{axis:'neg_z',range_deg:0}})
  change('Receiver 좌우 시야각 (°)',30)
  change('Receiver 주변 범위 (±°)',1)
  change('Receiver width (mm)',12)
  fireEvent.click(screen.getByRole('button',{name:'Add Receiver'}))
  const receiver=workspaceStore.getState().receivers[0]
  expect(receiver).toMatchObject({width_mm:12,view_angles:{horizontal_deg:30,range_deg:1,step_deg:1}})
  expect(leakPreviewStore.getState().result).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Edit Receiver 1'}))
  expect(screen.getByRole('spinbutton',{name:'Receiver 좌우 시야각 (°)'})).toHaveProperty('value','30.0')
  expect(screen.getByRole('spinbutton',{name:'Receiver 주변 범위 (±°)'})).toHaveProperty('value','1.0')
  fireEvent.click(screen.getByRole('button',{name:'Save Receiver'}))
  expect(workspaceStore.getState().receivers[0].view_angles).toEqual(receiver.view_angles)
  fireEvent.click(screen.getByRole('button', { name: 'Edit Receiver 1' }))
  const pose = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Receiver 좌표와 Tilt XYZ' })
  expect(pose.value).toContain(receiver.center.map(value => value.toFixed(4)).join(', '))
  expect(pose.value).toContain('Tilt XYZ (°):')
  fireEvent.click(screen.getByRole('button', { name: '일반 Receiver로 저장' }))
  const [original, copy] = workspaceStore.getState().receivers
  expect(original.view_angles).toEqual(receiver.view_angles)
  expect(copy.receiver_id).not.toBe(receiver.receiver_id)
  expect(copy.view_angles).toBeUndefined()
  expect(copy).toMatchObject({
    placement_mode: 'datum_plane', center: receiver.center, base_center: receiver.center,
    normal: receiver.normal, u_axis: receiver.u_axis, v_axis: receiver.v_axis,
    width_mm: receiver.width_mm, normal_flip: receiver.normal_flip, reference_mode: null,
  })
})

it('dispatches a configured sweep and blocks an excessive angle grid before saving', () => {
  const run=renderPanel()
  fireEvent.click(screen.getByRole('button',{name:'Add View Angle Receiver'}))
  change('Receiver 주변 범위 (±°)',10)
  change('Receiver 각도 간격 (°)',.1)
  expect(screen.getByRole('alert').textContent).toContain('121')
  expect((screen.getByRole('button',{name:'Add Receiver'}) as HTMLButtonElement).disabled).toBe(true)
  change('Receiver 주변 범위 (±°)',1)
  change('Receiver 각도 간격 (°)',1)
  fireEvent.click(screen.getByRole('button',{name:'Add Receiver'}))
  expect(screen.getByText(/9각도/).textContent).toContain('90,000 Ray')
  fireEvent.click(screen.getByRole('button',{name:'Run Ray Tracing'}))
  expect(run).toHaveBeenCalledWith('receiver_001')
  act(() => { const source=workspaceStore.getState().receivers[0]; workspaceStore.getState().actions.upsertReceiver({...source,receiver_id:'other',view_angles:undefined}) })
  expect(screen.getByRole('alert').textContent).toContain('하나만 활성화')
  expect((screen.getByRole('button',{name:'Run Ray Tracing'}) as HTMLButtonElement).disabled).toBe(true)

})

it('copies entered Preview viewing conditions without running Preview', () => {
  renderPanel()
  act(() => { leakPreviewStore.getState().toggleDirection('pos_x'); leakPreviewStore.getState().setObserver({horizontal_deg:20,vertical_deg:-10,range_deg:2,step_deg:1}) })
  fireEvent.click(screen.getByRole('button',{name:'Add View Angle Receiver'}))
  fireEvent.click(screen.getByRole('button',{name:'Preview 각도 가져오기'}))
  fireEvent.click(screen.getByRole('button',{name:'Add Receiver'}))
  expect(workspaceStore.getState().receivers[0].view_angles).toEqual({axis:'pos_x',horizontal_deg:20,vertical_deg:-10,range_deg:2,step_deg:1})
  expect(leakPreviewStore.getState().jobId).toBeNull()
})

it('preserves a Preview angle receiver plane when opening and saving without a legacy distance offset', () => {
  renderPanel()
  const original = { ...createViewAngleReceiver('receiver_001', createSceneFixture(), [30, 30, 10],
    { axis: 'neg_z', horizontal_deg: 80, vertical_deg: 20, range_deg: 0, step_deg: .5 }, 3),
    reference_mode: 'leak_preview_candidate', display_name: 'Preview Receiver 1', width_mm: 26, height_mm: 38 }
  act(() => workspaceStore.getState().actions.upsertReceiver(original))
  const config = structuredClone(workspaceStore.getState().rayTraceConfig)
  fireEvent.click(screen.getByRole('button', { name: 'Edit Preview Receiver 1' }))
  expect(screen.getByRole('spinbutton', { name: 'Receiver 좌우 시야각 (°)' })).toHaveProperty('value', '80.0')
  expect(screen.getByRole('spinbutton', { name: 'Receiver 상하 시야각 (°)' })).toHaveProperty('value', '20.0')
  expect(screen.getByRole('spinbutton', { name: 'Receiver 주변 범위 (±°)' })).toHaveProperty('value', '0.0')
  expect(workspaceStore.getState().placementPreviewReceiver?.center).toEqual(original.center)
  fireEvent.click(screen.getByRole('button', { name: 'Save Receiver' }))
  const saved = workspaceStore.getState().receivers[0]
  expect(saved.center).toEqual(original.center)
  expect(saved.normal).toEqual(original.normal)
  expect(saved.view_angles).toEqual(original.view_angles)
  expect(saved.base_center).toEqual(original.base_center)
  expect(saved.width_mm).toBe(original.width_mm)
  expect(saved.height_mm).toBe(original.height_mm)
  expect(saved.reference_mode).toBe('leak_preview_candidate')
  expect(workspaceStore.getState().rayTraceConfig).toEqual(config)
})
