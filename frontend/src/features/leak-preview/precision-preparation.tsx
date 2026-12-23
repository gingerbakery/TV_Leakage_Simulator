import { useEffect, useMemo, useState } from 'react'
import { Box3, Line3, Triangle, Vector3 } from 'three'
import type { EmitterAimSpec, EmitterSpec, ReceiverSpec, ScenePayload, Vec3 } from '@/api'
import { HelpTooltip } from '@/components/common/help-tooltip'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { NumberInput } from '@/components/ui/number-input'
import { createEmitterAim } from '@/features/raytracing/emitter-aim'
import { axesFromNormal, createDatumReceiver, rotationFromPlaneAxes } from '@/features/raytracing/ray-tracing-model'
import { clipPolygonAtAxis, type RoiPointTransform } from '@/features/roi/roi-selection'
import { useWorkspaceStore, workspaceSelectors } from '@/stores'
import type { RoiClipBox } from '@/stores'

const minDimension = 0.001
const axes = ['X', 'Y', 'Z'] as const
const vector = (p: { x: number; y: number; z: number }): Vec3 => [p.x, p.y, p.z]

interface Props {
  receiver: ReceiverSpec
  path?: Vec3[]
  scene: ScenePayload
  emitters: EmitterSpec[]
  transform: RoiPointTransform
  excluded: ReadonlySet<number>
  epsilon: number
  clipBox: RoiClipBox
  onCancel(): void
  onApply(receiver: ReceiverSpec, aim?: EmitterAimSpec): void
}

function facePoints(scene: ScenePayload, id: number, transform: RoiPointTransform): Vec3[] {
  const component = scene.mesh.face_component_ids[id]
  return (scene.mesh.faces[id] ?? []).map(index => {
    const point = scene.mesh.vertices[index]
    return component == null ? point : transform(component, point)
  })
}

function targetTouchesSource(aim: EmitterAimSpec, emitter: EmitterSpec, { scene, transform, epsilon, clipBox }: Props) {
  const u = new Vector3(...aim.u_axis)
  const v = new Vector3(...aim.v_axis)
  const n = new Vector3().crossVectors(u, v)
  const center = new Vector3(...aim.center)
  const clearance = Math.max(1e-9, 2 * epsilon)
  const local = (point: Vec3): Vec3 => {
    const p = new Vector3(...point).sub(center)
    return [p.dot(u), p.dot(v), p.dot(n)]
  }
  const overlaps = (points: Vec3[]) => {
    if (points.length !== 3) return false
    let clipped = clipPolygonAtAxis(clipPolygonAtAxis(points, 0, clipBox.xMin, true), 0, clipBox.xMax, false)
    clipped = clipPolygonAtAxis(clipPolygonAtAxis(clipped, 1, clipBox.yMin, true), 1, clipBox.yMax, false)
    if (!clipBox.zUnbounded && clipBox.zMin !== undefined && clipBox.zMax !== undefined) {
      clipped = clipPolygonAtAxis(clipPolygonAtAxis(clipped, 2, clipBox.zMin, true), 2, clipBox.zMax, false)
    }
    const slab = clipPolygonAtAxis(clipPolygonAtAxis(clipped.map(local), 2, -clearance, true), 2, clearance, false)
    if (aim.shape === 'rectangle') {
      const halfW = aim.width_mm / 2 + clearance
      const halfH = aim.height_mm / 2 + clearance
      return clipPolygonAtAxis(clipPolygonAtAxis(
        clipPolygonAtAxis(clipPolygonAtAxis(slab, 0, -halfW, true), 0, halfW, false), 1, -halfH, true), 1, halfH, false).length > 0
    }
    const radius = aim.radius_mm + clearance
    const shape = slab.map(([x, y]) => new Vector3(x, y, 0))
    const origin = new Vector3()
    return shape.some((point, index) => {
      const edge = new Line3(point, shape[(index + 1) % shape.length])
      if (point.lengthSq() <= radius ** 2) return true
      if (edge.distanceSq() > 0 && edge.closestPointToPoint(origin, true, new Vector3()).lengthSq() <= radius ** 2) return true
      return index > 0 && index + 1 < shape.length && new Triangle(shape[0], point, shape[index + 1]).containsPoint(origin)
    })
  }
  if (emitter.emitter_type === 'face') {
    const body = new Set(emitter.source_component_ids ?? [])
    const faces = new Set(emitter.face_indices)
    if (body.size) scene.mesh.face_component_ids.forEach((id, index) => { if (id != null && body.has(id)) faces.add(index) })
    return [...faces].some(id => overlaps(facePoints(scene, id, transform)))
  }
  let polygon = emitter.polygon_vertices
  if (emitter.surface_construction !== 'polygon_auto') {
    if (!emitter.center || !emitter.u_axis || !emitter.v_axis) return false
    const origin = new Vector3(...emitter.center)
    const eu = new Vector3(...emitter.u_axis).normalize()
    const ev = new Vector3(...emitter.v_axis).normalize()
    polygon = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => origin.clone()
      .addScaledVector(eu, x * (emitter.width_mm ?? 0) / 2)
      .addScaledVector(ev, y * (emitter.height_mm ?? 0) / 2).toArray())
  }
  return polygon.slice(1, -1).some((point, i) => overlaps([polygon[0], point, polygon[i + 2]]))
}

function receiverWarnings(receiver: ReceiverSpec, { scene, path, excluded, transform, epsilon }: Props) {
  const center = new Vector3(...receiver.center)
  const n = new Vector3(...receiver.normal).normalize()
  const basis = axesFromNormal(receiver.normal)
  const u = new Vector3(...(receiver.u_axis ?? basis.uAxis)).normalize()
  const v = new Vector3(...(receiver.v_axis ?? basis.vAxis)).normalize()
  const halfW = receiver.width_mm / 2
  const halfH = receiver.height_mm / 2
  const warnings: string[] = []
  if (path && path.length > 1) {
    const start = new Vector3(...path[path.length - 2])
    const direction = new Vector3(...path[path.length - 1]).sub(start).normalize()
    const cosine = n.dot(direction)
    const distance = center.clone().sub(start).dot(n) / cosine
    const hit = start.addScaledVector(direction, distance).sub(center)
    const acceptance = Math.cos(receiver.acceptance_angle_deg * Math.PI / 180)
    if (!Number.isFinite(distance) || distance < 0 || Math.abs(hit.dot(u)) > halfW || Math.abs(hit.dot(v)) > halfH ||
      (receiver.normal_flip ? cosine : -cosine) + 1e-9 < acceptance) {
      warnings.push('대표 Ray가 수광 범위 또는 수광각을 벗어납니다.')
    }
  }
  const clearance = Math.max(1e-6, epsilon)
  const box = new Box3(new Vector3(-halfW, -halfH, -clearance), new Vector3(halfW, halfH, clearance))
  const world = new Box3()
  for (const x of [-halfW, halfW]) for (const y of [-halfH, halfH]) {
    world.expandByPoint(center.clone().addScaledVector(u, x).addScaledVector(v, y))
  }
  world.expandByScalar(clearance)
  const contacts = scene.components.filter(component => !excluded.has(component.component_id) &&
    component.face_indices.some(id => {
      const points = facePoints(scene, id, transform)
      if (points.length !== 3 || axes.some((_, i) => points.every(point => point[i] < world.min.getComponent(i)) ||
        points.every(point => point[i] > world.max.getComponent(i)))) return false
      const projected = points.map(point => {
        const p = new Vector3(...point).sub(center)
        return new Vector3(p.dot(u), p.dot(v), p.dot(n))
      }) as [Vector3, Vector3, Vector3]
      return box.intersectsTriangle(new Triangle(...projected))
    })).map(component => component.component_name)
  if (contacts.length) warnings.push(`Receiver CAD 면 간섭 · ${contacts.join(', ')}`)
  return warnings
}

export function PrecisionPreparation(props: Props) {
  const { receiver, emitters, onApply, onCancel } = props
  const previewSource = emitters[0]
  const actions = useWorkspaceStore(workspaceSelectors.actions)
  const pickedFace = useWorkspaceStore(workspaceSelectors.datumFacePickResult)
  const [aimEnabled, setAimEnabled] = useState(false)
  const [picking, setPicking] = useState(false)
  const [target, setTarget] = useState<EmitterAimSpec>(() => ({
    ...createEmitterAim(receiver.center), enabled: true, width_mm: 10, height_mm: 10, radius_mm: 5,
  }))
  const [facePicked, setFacePicked] = useState(false)
  const [manual, setManual] = useState(false)
  const [center, setCenter] = useState(receiver.center)
  const [distance, setDistance] = useState(0)
  const [tilt, setTilt] = useState(() => rotationFromPlaneAxes(receiver.u_axis, receiver.v_axis, receiver.normal))
  const [width, setWidth] = useState(receiver.width_mm)
  const [height, setHeight] = useState(receiver.height_mm)
  const [pixelSize, setPixelSize] = useState(Math.max(receiver.width_mm / receiver.resolution[0], receiver.height_mm / receiver.resolution[1]))
  const [pixelEdited, setPixelEdited] = useState(false)
  const [acceptance, setAcceptance] = useState(receiver.acceptance_angle_deg)
  const [flip, setFlip] = useState(receiver.normal_flip)
  const [error, setError] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [confirmed, setConfirmed] = useState(false)
  const draft = useMemo(() => {
    if (!manual) return receiver
    const anchor = center.map((value, index) => value - distance * receiver.normal[index] * (receiver.normal_flip ? -1 : 1)) as Vec3
    const plane = createDatumReceiver(receiver.receiver_id, anchor, tilt)
    const resolution: [number, number] = pixelEdited || width !== receiver.width_mm || height !== receiver.height_mm
      ? [Math.max(1, Math.round(width / pixelSize)), Math.max(1, Math.round(height / pixelSize))]
      : receiver.resolution
    return { ...plane, display_name: receiver.display_name, reference_mode: receiver.reference_mode,
      observer_reference_path: receiver.observer_reference_path, width_mm: width, height_mm: height,
      normal_flip: flip, acceptance_angle_deg: acceptance, resolution }
  }, [manual, receiver, center, distance, tilt, width, height, flip, acceptance, pixelSize, pixelEdited])
  const validReceiver = [draft.width_mm, draft.height_mm, pixelSize].every(value => Number.isFinite(value) && value >= minDimension)
    && Number.isFinite(draft.acceptance_angle_deg) && draft.acceptance_angle_deg > 0 && draft.acceptance_angle_deg <= 180
    && draft.resolution.every(value => Number.isSafeInteger(value) && value <= 4000)
    && draft.center.every(Number.isFinite) && tilt.every(Number.isFinite)

  useEffect(() => {
    if (!picking || !pickedFace) return
    const normal = vector(pickedFace.normal)
    const { uAxis, vAxis } = axesFromNormal(normal)
    setTarget(current => ({ ...current, center: vector(pickedFace.center), u_axis: uAxis, v_axis: vAxis }))
    setFacePicked(true)
    setPicking(false)
    actions.setDatumFacePickArmed(false)
    actions.setDatumFacePickResult(null)
  }, [actions, pickedFace, picking])
  useEffect(() => {
    actions.setPlacementPreviewReceiver(validReceiver ? draft : null)
  }, [actions, draft, validReceiver])
  useEffect(() => {
    actions.setPlacementPreviewEmitter(aimEnabled && facePicked && previewSource
      ? { ...previewSource, enabled: true, visible: true, aim: target } : null)
  }, [actions, aimEnabled, facePicked, target, previewSource])
  useEffect(() => () => {
    actions.setDatumFacePickArmed(false)
    actions.setDatumFacePickResult(null)
    actions.setPlacementPreviewEmitter(null)
    actions.setPlacementPreviewReceiver(null)
  }, [actions])

  const change = (update: () => void) => {
    setError('')
    setWarnings([])
    setConfirmed(false)
    update()
  }
  const apply = () => {
    if (picking) return
    if (!validReceiver) { setError('Receiver 치수·각도·픽셀 크기를 확인하세요. 해상도는 축당 4,000 이하입니다.'); return }
    const aim = aimEnabled ? target : undefined
    if (aim) {
      if (!emitters.length) { setError('Preview 광원을 지정한 뒤 Target Aim을 설정하세요.'); return }
      if (!facePicked) { setError('뷰어에서 Target 기준 Surface를 선택하세요.'); return }
      if ([aim.width_mm, aim.height_mm, aim.radius_mm].some(value => !Number.isFinite(value) || value < minDimension)) {
        setError('Target 크기를 확인하세요.'); return
      }
      if (emitters.some(emitter => targetTouchesSource(aim, emitter, props))) {
        setError('Target과 발광면이 닿습니다. 다른 Surface를 선택하거나 Target 크기를 줄이세요.'); return
      }
    }
    if (manual && !confirmed) {
      const issues = receiverWarnings(draft, props)
      if (issues.length) { setWarnings(issues); setConfirmed(true); return }
    }
    onApply(draft, aim)
  }
  const number = (label: string, value: number, update: (next: number) => void, min?: number, shortLabel = label) =>
    <label key={label} className="min-w-0 space-y-1 text-xs"><span>{shortLabel}</span><NumberInput aria-label={label}
      className="h-8 w-full rounded border border-border bg-background px-2" min={min} value={value} decimals={4}
      onValueChange={value => change(() => update(value))} /></label>
  const tuple = (label: string, values: Vec3, update: (next: Vec3) => void) => (
    <fieldset className="grid grid-cols-3 gap-1.5"><legend className="text-xs">{label}</legend>
      {axes.map((axis, index) => number(`${label} ${axis}`, values[index], value => {
      const next = [...values] as Vec3
      next[index] = value
      update(next)
    }, undefined, axis))}</fieldset>
  )
  return <Dialog open modal={false} onOpenChange={open => { if (!open) onCancel() }}>
    <DialogContent showOverlay={false} showCloseButton={false} aria-describedby={undefined}
      className="left-3 max-h-[calc(100dvh-2rem)] max-w-[min(23rem,calc(100%-1.5rem))] translate-x-0 gap-2 overflow-y-auto p-3 sm:max-w-[23rem]"
      onInteractOutside={event => event.preventDefault()}>
    <DialogTitle className="flex items-center gap-1 text-sm font-semibold">정밀해석 준비 설정
      <HelpTooltip label="정밀해석 준비 설정 도움말">기존 광원 사양을 사용하고 ROI에서 발광면을 자릅니다. Receiver 거리 Δ는 자동 수광 방향의 바깥쪽 기준 오프셋입니다. Target은 선택한 Surface 중심과 방향을 사용하며 Rectangle 10×10 mm 또는 Circle 지름 10 mm로 시작합니다.</HelpTooltip>
    </DialogTitle>
    <div className="space-y-1.5 rounded border border-border p-2">
      <div className="flex flex-wrap items-center justify-between gap-1 text-xs font-medium">Receiver
        <select aria-label="Receiver 배치" className="h-8 rounded border border-border bg-background px-2"
          value={manual ? 'manual' : 'auto'} onChange={event => change(() => setManual(event.currentTarget.value === 'manual'))}>
          <option value="auto">자동</option><option value="manual">직접 지정</option>
        </select>
      </div>
      {manual ? <>
        {tuple('중심 (mm)', center, setCenter)}
        <div className="grid grid-cols-2 gap-1.5">
          {number('거리 Δ (mm)', distance, setDistance)}
          {number('Acceptance (°)', acceptance, setAcceptance, .01)}
        </div>
        {tuple('Tilt (°)', tilt, setTilt)}
        <div className="grid grid-cols-3 gap-1.5">
          {number('폭 (mm)', width, setWidth, minDimension)}
          {number('높이 (mm)', height, setHeight, minDimension)}
          {number('픽셀 (mm)', pixelSize, value => { setPixelSize(value); setPixelEdited(true) }, minDimension)}
        </div>
        <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={flip}
          onChange={event => change(() => setFlip(event.currentTarget.checked))} />Flip normal</label>
      </> : null}
      <div className="text-xs tabular-nums">{draft.width_mm.toFixed(2)} × {draft.height_mm.toFixed(2)} mm · {draft.resolution.join(' × ')} px · {draft.acceptance_angle_deg}°</div>
    </div>
    <div className="space-y-1.5 rounded border border-border p-2">
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-1 text-xs font-medium"><input type="checkbox" checked={aimEnabled} onChange={event => change(() => {
          setAimEnabled(event.currentTarget.checked)
          if (!event.currentTarget.checked) { setPicking(false); actions.setDatumFacePickArmed(false) }
        })} />Target Aim</label>
        {aimEnabled ? <Button size="xs" variant="outline" onClick={() => change(() => {
          actions.setDatumFacePickResult(null); actions.setDatumFacePickArmed(!picking); setPicking(!picking)
        })}>{picking ? '선택 취소' : facePicked ? 'Surface 다시 선택' : 'Surface 선택'}</Button> : null}
      </div>
      {aimEnabled ? <>
        {picking ? <div className="text-xs" role="status">3D Viewer에서 Surface 선택</div>
          : facePicked ? <div className="text-xs tabular-nums">Surface · {target.center.map(value => value.toFixed(2)).join(', ')} mm</div> : null}
        <select aria-label="Target 형상" className="h-8 w-full rounded border border-border bg-background px-2 text-xs"
          value={target.shape} onChange={event => change(() => setTarget({ ...target, shape: event.currentTarget.value as EmitterAimSpec['shape'] }))}>
          <option value="rectangle">Rectangle</option><option value="circle">Circle</option>
        </select>
        <div className="grid grid-cols-2 gap-1.5">{target.shape === 'rectangle' ? <>
          {number('Target 폭 (mm)', target.width_mm, value => setTarget({ ...target, width_mm: value }), minDimension)}
          {number('Target 높이 (mm)', target.height_mm, value => setTarget({ ...target, height_mm: value }), minDimension)}
        </> : number('Target 지름 (mm)', target.radius_mm * 2, value => setTarget({ ...target, radius_mm: value / 2 }), minDimension)}</div>
      </> : null}
    </div>
    {error || warnings.length ? <div role="alert" className="space-y-1 text-xs text-amber-700 dark:text-amber-400">
      {error ? <div>{error}</div> : null}{warnings.map(warning => <div key={warning}>{warning}</div>)}
    </div> : null}
    <div className="flex justify-end gap-2">
      <Button size="sm" variant="ghost" onClick={onCancel}>취소</Button>
      <Button size="sm" autoFocus disabled={picking} onClick={apply}>{confirmed ? '경고 확인 후 생성' : '생성'}</Button>
    </div>
    </DialogContent>
  </Dialog>
}
