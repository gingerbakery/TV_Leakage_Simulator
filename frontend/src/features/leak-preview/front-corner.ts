import { Box3, Ray, Triangle, Vector3 } from 'three'
import type { ScenePayload, Vec3 } from '@/api'
import { createDatumReceiver, createFaceEmitter, rotationFromPlaneAxes } from '@/features/raytracing/ray-tracing-model'
import { clipPolygonAtAxis, groupRoiFacesByComponent, resolveFacesInRoiBox, type RoiPointTransform } from '@/features/roi/roi-selection'
import type { RoiClipBox, RoiScopeInput } from '@/stores'

export const frontCornerLabel = '정면 코너(하단)'
export const frontCornerEmitterId = 'Front Corner DP'
export const frontCornerReceiverId = 'Front Corner FRONT'
const tolerance = 1e-5

interface CornerInput {
  scene: ScenePayload
  materials: { enabled: boolean; componentId: number; targetType: string; baseMaterialId: string }[]
  excluded: number[]
  transform: RoiPointTransform
  roiSize?: number
}

export function buildFrontCorner({ scene, materials, excluded, transform, roiSize = 50 }: CornerInput) {
  const excludedSet = new Set(excluded)
  const components = scene.components.filter(c => !excludedSet.has(c.component_id))
  const findPart = (material: string, label: string) => {
    const found = components.filter(c => materials.some(a => a.enabled && a.targetType === 'part' &&
      a.componentId === c.component_id && a.baseMaterialId === material))
    if (found.length !== 1) throw new Error(`${label} 부품에 재질을 하나만 지정하세요.`)
    return found[0]
  }
  const dp = findPart('optical_diffuser_plate', 'DP')
  const cell = findPart('lcd_open_cell_rear', 'Cell')
  const triangles = (component: typeof dp) => component.face_indices.map(id => ({
    id, points: scene.mesh.faces[id].map(index => transform(component.component_id, scene.mesh.vertices[index])),
  }))
  const dpTriangles = triangles(dp)
  const cellTriangles = triangles(cell)
  const limits = (points: Iterable<Vec3>) => {
    const box = new Box3()
    for (const point of points) box.expandByPoint(new Vector3(...point))
    return box
  }
  const dpBounds = limits(dpTriangles.flatMap(face => face.points))
  const cellBounds = limits(cellTriangles.flatMap(face => face.points))
  const assembly = new Box3()
  for (const c of components) {
    for (const id of c.face_indices) {
      for (const index of scene.mesh.faces[id]) {
        assembly.expandByPoint(new Vector3(...transform(c.component_id, scene.mesh.vertices[index])))
      }
    }
  }
  if (!Number.isFinite(roiSize) || roiSize <= 0 || assembly.max.x - assembly.min.x < roiSize - tolerance ||
    assembly.max.y - assembly.min.y < roiSize - tolerance) {
    throw new Error(`도면에 ${roiSize} × ${roiSize} mm 코너 ROI를 배치할 수 없습니다. 전체 또는 확대 도면을 사용하세요.`)
  }
  const x0 = assembly.max.x - roiSize
  const y1 = assembly.min.y + roiSize
  const zCell = cellBounds.max.z
  const zDp = dpBounds.min.z
  const cellFront = cellTriangles.filter(face => face.points.every(point => Math.abs(point[2] - zCell) <= tolerance))
  const dpBottom = dpTriangles.filter(face => face.points.every(point => Math.abs(point[2] - zDp) <= tolerance))
  const cellFrontBounds = limits(cellFront.flatMap(face => face.points))
  if (cellFrontBounds.isEmpty() || !dpBottom.length) throw new Error('축에 평행한 Cell 상측면과 DP 바닥면을 확인하세요.')
  const clipped = limits(dpBottom.flatMap(({ points }) => {
    const x = clipPolygonAtAxis(clipPolygonAtAxis(points, 0, x0, true), 0, assembly.max.x, false)
    return clipPolygonAtAxis(clipPolygonAtAxis(x, 1, assembly.min.y, true), 1, y1, false)
  }))
  if (clipped.isEmpty() || clipped.max.x - clipped.min.x <= tolerance || clipped.max.y - clipped.min.y <= tolerance) {
    throw new Error('코너 ROI와 DP 바닥면이 겹치지 않습니다.')
  }
  const yReceiver = (cellFrontBounds.min.y + cellFrontBounds.max.y) / 2 - 2.5
  // Probe just inside the Cell thickness so a lamination on the front face
  // sharing the Cell's edge does not masquerade as the adjacent sidewall.
  const sectionZ = zCell - Math.min(0.001, (zCell - cellBounds.min.z) / 2)
  const ray = new Ray(new Vector3(cellFrontBounds.max.x - tolerance, yReceiver, sectionZ), new Vector3(1, 0, 0))
  const hit = new Vector3()
  let xInner = Infinity
  for (const c of components) {
    if (c === cell || c === dp || materials.some(a => a.enabled && a.componentId === c.component_id &&
      a.targetType === 'part' && a.baseMaterialId === 'foam_absorber_general')) continue
    for (const { points } of triangles(c)) {
      const [a, b, d] = points.map(p => new Vector3(...p))
      if (ray.intersectTriangle(a, b, d, false, hit) && hit.x >= cellFrontBounds.max.x - tolerance) {
        xInner = Math.min(xInner, hit.x)
      }
    }
  }
  if (!Number.isFinite(xInner)) throw new Error('Receiver 높이에서 Cell 다음 +X 내측면을 찾을 수 없습니다.')
  const u: Vec3 = [1, 0, 0]
  const v: Vec3 = [0, 0.5, -Math.sqrt(3) / 2]
  const tilt = rotationFromPlaneAxes(u, v, null)
  const baseCenter: Vec3 = [xInner - 1.5, yReceiver, zCell + 1.5 * Math.sqrt(3) / 2]
  const receiver = {
    ...createDatumReceiver(frontCornerReceiverId, baseCenter, tilt),
    source_face_indices: cellFront.map(face => face.id),
    width_mm: 3, height_mm: 3, resolution: [15, 15] as [number, number],
    acceptance_angle_deg: 20, normal_flip: true,
  }
  const receiverCenter = new Vector3(...baseCenter)
  const rv = new Vector3(...v)
  const rn = new Vector3(1, 0, 0).cross(rv)
  const receiverBox = new Box3(new Vector3(-1.5, -1.5, -tolerance), new Vector3(1.5, 1.5, tolerance))
  const project = (p: Vec3) => {
    const delta = new Vector3(...p).sub(receiverCenter)
    return new Vector3(delta.x, delta.dot(rv), delta.dot(rn))
  }
  const sectionRay = new Ray(receiverCenter, new Vector3(1, 0, 0))
  const interference = []
  for (const c of components) {
    const crossings = new Set<number>()
    let intersects = false
    for (const { points } of triangles(c)) {
      const [a, b, d] = points.map(project)
      if (receiverBox.intersectsTriangle(new Triangle(a, b, d))) intersects = true
      const [p, q, r] = points.map(point => new Vector3(...point))
      if (sectionRay.intersectTriangle(p, q, r, false, hit) && hit.x > receiverCenter.x + tolerance) {
        crossings.add(Math.round(hit.x / tolerance))
      }
    }
    if (intersects || crossings.size % 2 === 1) interference.push(c.component_name)
  }
  const clipBox: RoiClipBox = { plane: 'xyz', xMin: x0, xMax: assembly.max.x,
    yMin: assembly.min.y, yMax: y1, zMin: assembly.min.z - 1, zMax: assembly.max.z + 1 }
  const roi: RoiScopeInput = {
    label: frontCornerLabel, source: 'box', view: 'coordinate', clipBox, emissionOnly: true,
    components: groupRoiFacesByComponent(scene, resolveFacesInRoiBox(scene, clipBox, excluded, [], transform), {}, transform),
  }
  const width = clipped.max.x - clipped.min.x
  const emitter = {
    ...createFaceEmitter(frontCornerEmitterId, dpBottom.map(face => face.id)),
    normal_mode: 'custom' as const, custom_normal: [0, 0, 1] as Vec3, normal_flip: false,
    emission_direction: 'forward' as const, power_mode: 'total' as const,
    power_lumen: 1, roi_power_reference: 'clipped_surface' as const, ray_count: 200_000_000,
    aim: {
      enabled: true, shape: 'rectangle' as const,
      center: [(clipped.min.x + clipped.max.x) / 2, dpBounds.min.y - 0.01, zDp + 1.5] as Vec3,
      u_axis: u, v_axis: [0, 0, 1] as Vec3, width_mm: width, height_mm: 3, radius_mm: width / 2,
      show_in_viewer: true, distribution: 'uniform_target_area' as const, power_reference: 'aim_region' as const,
    },
  }
  return { roi, emitter, receiver, interference }
}
