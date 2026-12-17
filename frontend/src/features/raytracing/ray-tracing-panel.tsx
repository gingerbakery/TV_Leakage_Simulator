import { RoiSelectionPanel } from '@/features/roi'
import { CollapsibleSection } from '@/components/common/collapsible-section'
import { createViewAngleReceiver, defaultReceiverView, receiverViewDirections, receiverViewAnglePairs } from './receiver-view'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type {
  EmitterDistribution,
  EmitterPowerMode,
  EmitterSpec,
  RayTraceConfigRequest,
  RayTraceJob,
  RayTraceResult,
  ReceiverSpec,
  ReceiverViewAngles,
  ScenePayload,
  Vec3,
} from '@/api'
import {
  Activity,
  Aperture,
  Camera,
  Eye,
  EyeOff,
  CircleDot,
  Lightbulb,
  ListChecks,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
} from 'lucide-react'

import {
  apiClient,
  apiQueryKeys,
  useRayTraceJobQuery,
  useGpuCudaStatusQuery,
  useStartRayTraceMutation,
  useStopRayTraceMutation,
} from '@/api'
import {
  AppDialog,
  HelpTooltip,
  ViewerFacePickControl,
} from '@/components/common'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { NumberInput } from '@/components/ui/number-input'
import { cn } from '@/lib/utils'
import {
  defaultRayTraceConfig,
  maxReflectionDepth,
  snapshotCadCasesForRayTrace,
  useWorkspaceStore,
  workspaceSelectors,
  workspaceStore,
  type RoiScope,
} from '@/stores'
import { roiClippedSurfaceCentroid } from '@/features/roi/roi-clipped-geometry'
import { leakPreviewStore, useLeakPreviewStore } from '@/features/leak-preview'

import {
  axesFromNormal,
  buildRayTraceRequest,
  convergenceSegmentSeed,
  createCurrentViewReceiver,
  createDatumEmitter,
  createDatumReceiver,
  createFaceEmitter,
  distributeIntegerBudget,
  groupSelectedCadFaces,
  mergeConvergenceRayTraceResults,
  metricErrorPercent,
  nextSpecId,
  planeAxesFromRotation,
  rayObjectDisplayName,
  receiverMeetsStatisticalTarget,
  rotationFromPlaneAxes,
  type ViewerCameraFrame,
} from './ray-tracing-model'
import { ComputeDeviceSelector } from './compute-device-selector'
import { isGpuCudaStatusReady } from './gpu-cuda-status'
import { createEmitterAim, isEmitterAimValid } from './emitter-aim'
import { EmitterAimEditor } from './emitter-aim-editor'
import { getLeakPreviewBounds } from '@/features/leak-preview/leak-preview-geometry'
import { buildPrecisionPreviewConstraints } from './precision-preview-constraints'

export interface RayObjectEditRequest {
  id: string
  kind: 'emitter' | 'receiver'
}

interface RayTracingPanelProps {
  scene?: ScenePayload
  cameraFrame: ViewerCameraFrame | null
  editRequest?: RayObjectEditRequest | null
  autoConvergenceCancelToken?: number
  batchRayTracingRunning?: boolean
  batchRayTracingProgress?: number
  onOpenBatchRayTracing?(): void
  onRunReceiverViewSweep?(receiverId: string): void
  onOpenReceiverViewSweep?(): void
  receiverViewSweepRunning?: boolean
  onEditRequestHandled?(): void
  previewDiagnosticsRef?(element: HTMLDivElement | null): void
}

type EmitterCreationMode = 'face' | 'body' | 'datum_plane'
type ReceiverCreationMode = 'datum_plane' | 'current_view' | 'view_angle'
type FaceEmitterGrouping = 'combined' | 'per_cad_face'
type ArrayPowerBasis = 'total_array' | 'per_led'

const receiverDefaultSizeMm = 30
const currentViewDefaultDistanceMm = 30

const inputClassName =
  'h-8 w-full rounded-lg border border-input bg-background px-2.5 text-base outline-none focus:border-primary focus:ring-2 focus:ring-primary/20'
const fieldLabelClassName = 'grid min-w-0 content-start gap-1 text-sm font-medium'

function sceneCenter(scene: ScenePayload | undefined): Vec3 {
  if (!scene || scene.components.length === 0) return [0, 0, 0]
  const minimum: Vec3 = [Infinity, Infinity, Infinity]
  const maximum: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (const component of scene.components) {
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis], component.bbox_min[axis])
      maximum[axis] = Math.max(maximum[axis], component.bbox_max[axis])
    }
  }
  return [
    (minimum[0] + maximum[0]) / 2,
    (minimum[1] + maximum[1]) / 2,
    (minimum[2] + maximum[2]) / 2,
  ]
}

function countCadFaces(
  scene: ScenePayload | undefined,
  faceIds: number[],
): number {
  const sourceIds = scene?.mesh.face_source_ids
  if (!sourceIds) return faceIds.length
  return new Set(faceIds.map((faceId) => sourceIds[faceId] ?? faceId)).size
}

function NumberField({
  label,
  ariaLabel,
  value,
  onChange,
  min,
  max,
  step = 'any',
  decimals,
  groupThousands,
  disabled = false,
  description,
  className = '',
  labelClassName = '',
}: {
  label: string
  ariaLabel?: string
  value: number
  onChange(value: number): void
  min?: number
  max?: number
  step?: number | 'any'
  decimals?: number
  groupThousands?: boolean
  disabled?: boolean
  description?: string
  className?: string
  labelClassName?: string
}) {
  return (
    <label className={`${fieldLabelClassName} ${className}`}>
      <span className={`flex items-center gap-1.5 ${labelClassName}`}>
        {label}
        {description ? (
          <HelpTooltip label={`${label} 도움말`}>{description}</HelpTooltip>
        ) : null}
      </span>
      <NumberInput
        className={inputClassName}
        aria-label={ariaLabel ?? label}
        value={value}
        min={min}
        max={max}
        step={step}
        decimals={decimals}
        groupThousands={groupThousands}
        disabled={disabled}
        onValueChange={onChange}
      />
    </label>
  )
}

function RunOptionCheckbox({
  label,
  help,
  checked,
  disabled,
  status,
  onChange,
}: {
  label: string
  help: string
  checked: boolean
  disabled: boolean
  status?: string
  onChange(checked: boolean): void
}) {
  return (
    <label className="flex min-h-8 items-center gap-2 rounded-lg border border-input bg-background px-2.5 text-sm font-medium">
      <input
        type="checkbox"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <span className="flex items-center gap-1.5">
        {label}
        <HelpTooltip label={`${label} 도움말`}>{help}</HelpTooltip>
      </span>
      {status ? <span className="ml-auto shrink-0 text-xs text-muted-foreground">{status}</span> : null}
    </label>
  )
}

function VectorFields({
  label,
  help,
  labels,
  ariaLabels,
  value,
  decimals = 1,
  onChange,
}: {
  label: string
  help?: string
  labels: [string, string, string]
  /** Accessible names, when the visible labels alone would collide with
   * another field group in the same dialog (e.g. multiple "X" fields). */
  ariaLabels?: [string, string, string]
  value: Vec3
  decimals?: number
  onChange(value: Vec3): void
}) {
  return (
    <fieldset className="space-y-1.5">
      <legend className="flex items-center gap-1.5 text-sm font-semibold text-muted-foreground">
        {label}
        {help ? (
          <HelpTooltip label={`${label} 도움말`}>{help}</HelpTooltip>
        ) : null}
      </legend>
      <div className="grid grid-cols-3 gap-2">
        {labels.map((axisLabel, axis) => (
          <NumberField
            key={axisLabel}
            label={axisLabel}
            ariaLabel={ariaLabels?.[axis]}
            value={value[axis]}
            decimals={decimals}
            onChange={(nextValue) => {
              const next: Vec3 = [...value]
              next[axis] = Number.isFinite(nextValue) ? nextValue : 0
              onChange(next)
            }}
          />
        ))}
      </div>
    </fieldset>
  )
}

function EmitterDialog({
  open,
  mode,
  scene,
  roiScopes,
  selectedFaceIds,
  selectedComponentIds,
  existingIds,
  existingGroupIds,
  initialEmitter,
  initialEmitterGroup,
  onOpenChange,
  onApply,
}: {
  open: boolean
  mode: EmitterCreationMode
  scene?: ScenePayload
  roiScopes: RoiScope[]
  selectedFaceIds: number[]
  selectedComponentIds: number[]
  existingIds: string[]
  existingGroupIds: string[]
  initialEmitter?: EmitterSpec | null
  initialEmitterGroup?: EmitterSpec[]
  onOpenChange(open: boolean): void
  onApply(emitters: EmitterSpec[]): void
}) {
  const defaultCenter = useMemo(() => sceneCenter(scene), [scene])
  const [center, setCenter] = useState<Vec3>(defaultCenter)
  const [rotation, setRotation] = useState<Vec3>([0, 0, 0])
  const [width, setWidth] = useState(20)
  const [height, setHeight] = useState(20)
  const [powerMode, setPowerMode] =
    useState<EmitterPowerMode>('set_luminance')
  const [power, setPower] = useState(1)
  const [powerDensity, setPowerDensity] = useState(100)
  const [luminanceNit, setLuminanceNit] = useState(500)
  const [rayCount, setRayCount] = useState(defaultRayTraceConfig.ray_count)
  const [distribution, setDistribution] =
    useState<EmitterDistribution>('lambertian')
  const [sigma, setSigma] = useState(12)
  const [emissionDirection, setEmissionDirection] =
    useState<'forward' | 'reverse' | 'both'>('forward')
  const normalFlip = emissionDirection === 'reverse'
  const defaultAimCenter = useMemo<Vec3>(() => [defaultCenter[0], defaultCenter[1], defaultCenter[2] + 30], [defaultCenter])
  const [aim, setAim] = useState(() => createEmitterAim(defaultAimCenter))
  const [datumFaceAssigned, setDatumFaceAssigned] = useState(false)
  const [sourceFaceIds, setSourceFaceIds] = useState<number[]>([])
  const [faceGrouping, setFaceGrouping] =
    useState<FaceEmitterGrouping>('combined')
  const [arrayPowerBasis, setArrayPowerBasis] =
    useState<ArrayPowerBasis>('total_array')
  const actions = useWorkspaceStore(workspaceSelectors.actions)
  const datumFacePickArmed = useWorkspaceStore(
    workspaceSelectors.datumFacePickArmed,
  )
  const datumFacePickResult = useWorkspaceStore(
    workspaceSelectors.datumFacePickResult,
  )
  const emitterFaceSelectionArmed = useWorkspaceStore(
    workspaceSelectors.emitterFaceSelectionArmed,
  )
  const emitterSelectionTarget = useWorkspaceStore(
    workspaceSelectors.emitterSelectionTarget,
  )

  useEffect(() => {
    if (!open) return
    setCenter(initialEmitter?.center ?? defaultCenter)
    setRotation(
      rotationFromPlaneAxes(
        initialEmitter?.u_axis ?? null,
        initialEmitter?.v_axis ?? null,
        initialEmitter?.custom_normal ?? null,
      ),
    )
    setWidth(initialEmitter?.width_mm ?? 20)
    setHeight(initialEmitter?.height_mm ?? 20)
    const group = initialEmitterGroup?.length ? initialEmitterGroup : null
    const groupPowerBasis = group?.[0]?.array_power_basis ?? 'total_array'
    setPowerMode(initialEmitter?.power_mode ?? 'set_luminance')
    setPower(
      group && initialEmitter?.power_mode === 'total' && groupPowerBasis === 'total_array'
        ? group.reduce((sum, emitter) => sum + emitter.power_lumen, 0)
        : initialEmitter?.power_lumen ?? 1,
    )
    setPowerDensity(
      initialEmitter?.power_density_lm_per_m2 ?? 100,
    )
    setLuminanceNit(initialEmitter?.luminance_nit ?? 500)
    setRayCount(
      group
        ? group.reduce((sum, emitter) => sum + emitter.ray_count, 0)
        : initialEmitter?.ray_count ?? defaultRayTraceConfig.ray_count,
    )
    setDistribution(
      initialEmitter?.direction_distribution ?? 'lambertian',
    )
    setSigma(initialEmitter?.gaussian_sigma_deg ?? 12)
    setEmissionDirection(
      initialEmitter?.emission_direction ??
        (initialEmitter?.normal_flip ? 'reverse' : 'forward'),
    )
    setAim(initialEmitter?.aim ?? createEmitterAim(defaultAimCenter))
    setDatumFaceAssigned(
      mode === 'datum_plane' && Boolean(initialEmitter),
    )
    const initialSourceFaceIds =
      mode === 'face'
        ? (group
            ? group.flatMap((emitter) => emitter.face_indices)
            : initialEmitter?.face_indices ?? [])
        : (initialEmitter?.source_face_indices ?? [])
    setSourceFaceIds(initialSourceFaceIds)
    setFaceGrouping('combined')
    setArrayPowerBasis(groupPowerBasis)
    if (mode === 'face' && initialEmitter) {
      actions.setSelectedFaceIds(initialSourceFaceIds)
    } else if (mode === 'body' && initialEmitter) {
      actions.setSelectedComponentIds(initialEmitter.source_component_ids ?? [])
    } else if (mode === 'datum_plane') {
      actions.setSelectedFaceIds(initialSourceFaceIds)
    }
  }, [actions, defaultCenter, defaultAimCenter, initialEmitter, initialEmitterGroup, mode, open])

  // Same pick-a-face-in-the-viewer channel Receiver's Datum Plane uses -
  // reused as-is since both just want a starting center/rotation.
  useEffect(() => {
    if (!open || mode !== 'datum_plane' || !datumFacePickResult) return
    const { center: pickedCenter, normal: pickedNormal } =
      datumFacePickResult
    const nextCenter: Vec3 = [pickedCenter.x, pickedCenter.y, pickedCenter.z]
    const normalVector: Vec3 = [
      pickedNormal.x,
      pickedNormal.y,
      pickedNormal.z,
    ]
    const { uAxis, vAxis } = axesFromNormal(normalVector)
    setCenter(nextCenter)
    setRotation(rotationFromPlaneAxes(uAxis, vAxis, normalVector))
    // Re-selecting a CAD face explicitly adopts the Receiver front-view
    // convention: look from the arrow start along the arrow, X+ right/Y+ up.
    setEmissionDirection('reverse')
    setDatumFaceAssigned(true)
    setSourceFaceIds(datumFacePickResult.faceIds)
    actions.setDatumFacePickResult(null)
  }, [actions, mode, open, datumFacePickResult])

  useEffect(() => {
    if (open) return
    actions.setDatumFacePickArmed(false)
  }, [actions, open])

  const emitterFaceIds = mode === 'face' ? selectedFaceIds : []
  const emitterBodyComponentIds = mode === 'body' ? selectedComponentIds : []
  const activeRoiClipBoxes = useMemo(
    () => roiScopes.flatMap((scope) =>
      scope.active && scope.clipBox ? [scope.clipBox] : [],
    ),
    [roiScopes],
  )
  const roiClippedEmitterCenter = useMemo(
    () => scene && mode === 'face' && emitterFaceIds.length > 0
      ? roiClippedSurfaceCentroid(scene, emitterFaceIds, activeRoiClipBoxes)
      : null,
    [activeRoiClipBoxes, emitterFaceIds, mode, scene],
  )
  useEffect(() => {
    if (
      !open ||
      mode !== 'face' ||
      initialEmitter ||
      !scene ||
      !roiClippedEmitterCenter ||
      emitterFaceIds.length === 0
    ) return
    const normalSum = emitterFaceIds.reduce((sum, faceId) => {
      const normal = scene.mesh.face_normals[faceId]
      const area = scene.mesh.face_areas_mm2[faceId] ?? 0
      if (!normal || area <= 0) return sum
      return [
        sum[0] + normal[0] * area,
        sum[1] + normal[1] * area,
        sum[2] + normal[2] * area,
      ] as Vec3
    }, [0, 0, 0] as Vec3)
    const normalLength = Math.hypot(...normalSum)
    const direction: Vec3 = normalLength > 1e-9
      ? normalSum.map((value) =>
          value / normalLength * (normalFlip ? -1 : 1),
        ) as Vec3
      : [0, 0, normalFlip ? -1 : 1]
    setAim((current) => ({
      ...current,
      center: [
        roiClippedEmitterCenter[0] + direction[0] * 30,
        roiClippedEmitterCenter[1] + direction[1] * 30,
        roiClippedEmitterCenter[2] + direction[2] * 30,
      ],
    }))
  }, [
    emitterFaceIds,
    initialEmitter,
    mode,
    normalFlip,
    open,
    roiClippedEmitterCenter,
    scene,
  ])
  const emitterCadFaceCount = countCadFaces(scene, emitterFaceIds)
  const emitterCadFaceGroups = useMemo(
    () => groupSelectedCadFaces(scene, emitterFaceIds),
    [emitterFaceIds, scene],
  )
  const emitterAreaMm2 =
    mode === 'datum_plane'
      ? Math.max(0, width) * Math.max(0, height)
      : mode === 'body'
        ? emitterBodyComponentIds.reduce((sum, componentId) =>
            sum + (scene?.components.find(
              (component) => component.component_id === componentId,
            )?.area_mm2 ?? 0), 0)
      : emitterFaceIds.reduce(
          (sum, faceId) =>
            sum + (scene?.mesh.face_areas_mm2[faceId] ?? 0),
          0,
        )
  const luminancePowerDensity = Math.PI * Math.max(0, luminanceNit)
  const luminanceTotalFlux =
    luminancePowerDensity * emitterAreaMm2 * 1e-6
  const canApply =
    (mode === 'datum_plane' ||
      (mode === 'face' && emitterFaceIds.length > 0) ||
      (mode === 'body' && emitterBodyComponentIds.length > 0))
    && (!aim.enabled || isEmitterAimValid(aim))
  const previewEmitter = useMemo(() => {
    if (!open) return null
    const previewId = initialEmitter?.emitter_id ?? '__placement_preview_emitter__'
    if (mode === 'face') return {
      ...createFaceEmitter(previewId, emitterFaceIds),
      ...(initialEmitter?.normal_mode === 'custom'
        ? { normal_mode: initialEmitter.normal_mode, custom_normal: initialEmitter.custom_normal }
        : {}),
      aim,
      normal_flip: normalFlip,
      emission_direction: emissionDirection,
      enabled: initialEmitter?.enabled ?? true,
      visible: initialEmitter?.visible ?? true,
    }
    if (mode === 'body') return {
      ...createFaceEmitter(previewId, []),
      source_component_ids: emitterBodyComponentIds,
      aim,
      normal_flip: normalFlip,
      emission_direction: emissionDirection,
      enabled: initialEmitter?.enabled ?? true,
      visible: initialEmitter?.visible ?? true,
    }
    const emitter = createDatumEmitter(previewId, center, rotation)
    const axes = planeAxesFromRotation(rotation)
    return {
      ...emitter,
      center,
      u_axis: axes.uAxis,
      v_axis: axes.vAxis,
      custom_normal: axes.normal,
      width_mm: Math.max(0.001, width),
      height_mm: Math.max(0.001, height),
      normal_flip: normalFlip,
      emission_direction: emissionDirection,
      aim,
      enabled: initialEmitter?.enabled ?? true,
      visible: initialEmitter?.visible ?? true,
    }
  }, [
    aim,
    emitterFaceIds,
    emitterBodyComponentIds,
    center,
    height,
    initialEmitter,
    mode,
    normalFlip,
    emissionDirection,
    open,
    rotation,
    width,
  ])

  useEffect(() => {
    actions.setPlacementPreviewEmitter(previewEmitter)
  }, [actions, previewEmitter])

  useEffect(
    () => () => actions.setPlacementPreviewEmitter(null),
    [actions],
  )

  const handleApply = () => {
    if (!canApply) return
    const axes = planeAxesFromRotation(rotation)
    const buildEmitter = (
      emitterId: string,
      faceIds: number[],
      emitterPower: number,
      emitterRayCount: number,
      baseEmitter: EmitterSpec | null = initialEmitter ?? null,
    ): EmitterSpec => {
      const emitter = mode === 'face' || mode === 'body'
        ? createFaceEmitter(emitterId, faceIds)
        : createDatumEmitter(emitterId, center, rotation)
      const localCenter = mode === 'face' && scene
        ? roiClippedSurfaceCentroid(scene, faceIds, activeRoiClipBoxes)
        : null
      const localAim = aim.mode === 'sphere' && localCenter && scene
        ? (() => {
            const normalSum = faceIds.reduce((sum, faceId) => {
              const normal = scene.mesh.face_normals[faceId]
              const area = scene.mesh.face_areas_mm2[faceId] ?? 0
              if (!normal || area <= 0) return sum
              return [
                sum[0] + normal[0] * area,
                sum[1] + normal[1] * area,
                sum[2] + normal[2] * area,
              ] as Vec3
            }, [0, 0, 0] as Vec3)
            const length = Math.hypot(...normalSum)
            const direction: Vec3 = length > 1e-9
              ? normalSum.map((value) => value / length * (normalFlip ? -1 : 1)) as Vec3
              : [0, 0, normalFlip ? -1 : 1]
            return {
              ...aim,
              center: [
                localCenter[0] + direction[0] * 30,
                localCenter[1] + direction[1] * 30,
                localCenter[2] + direction[2] * 30,
              ] as Vec3,
            }
          })()
        : aim
      return {
        ...baseEmitter,
        ...emitter,
        ...(mode === 'datum_plane'
          ? {
              source_face_indices: sourceFaceIds,
              center,
              u_axis: axes.uAxis,
              v_axis: axes.vAxis,
              custom_normal: axes.normal,
              width_mm: Math.max(0.001, width),
              height_mm: Math.max(0.001, height),
            }
          : mode === 'body'
            ? { source_component_ids: emitterBodyComponentIds }
            : baseEmitter?.normal_mode === 'custom'
              ? { normal_mode: baseEmitter.normal_mode, custom_normal: baseEmitter.custom_normal }
            : {}),
        power_mode: powerMode,
        power_lumen: emitterPower,
        power_density_lm_per_m2: Math.max(0, powerDensity),
        luminance_nit: Math.max(0, luminanceNit),
        ray_count: emitterRayCount,
        seed: baseEmitter?.seed ?? emitter.seed,
        direction_distribution: distribution,
        gaussian_sigma_deg: Math.max(0.1, sigma),
        normal_flip: normalFlip,
        emission_direction: emissionDirection,
        aim: localAim,
        enabled: baseEmitter?.enabled ?? true,
        visible: baseEmitter?.visible ?? true,
      }
    }

    const groupToUpdate = initialEmitterGroup?.length && initialEmitterGroup.length > 1
      ? initialEmitterGroup
      : null
    if (groupToUpdate) {
      // Copy Setup deliberately clears source CAD face IDs because tessellation
      // IDs are not portable between models. Rebuild the array membership from
      // the surfaces currently selected in the target Scene. This also lets an
      // existing per-face array be reassigned without deleting it first.
      const selectedGroups = emitterCadFaceGroups
      const areas = selectedGroups.map((faceIds) => faceIds.reduce(
        (sum, faceId) => sum + (scene?.mesh.face_areas_mm2[faceId] ?? 0),
        0,
      ))
      const rayWeights = powerMode === 'total' ? areas.map(() => 1) : areas
      const rayCounts = distributeIntegerBudget(rayCount, rayWeights)
      const allocatedIds = [...existingIds]
      const updated = selectedGroups.map((faceIds, index) => {
        const member = groupToUpdate[index] ?? null
        const emitterId = member?.emitter_id ?? nextSpecId('emitter', allocatedIds)
        if (!member) allocatedIds.push(emitterId)
        const emitterPower = powerMode === 'total' && arrayPowerBasis === 'total_array'
          ? Math.max(0, power) / selectedGroups.length
          : Math.max(0, power)
        return {
          ...buildEmitter(
            emitterId,
            faceIds,
            emitterPower,
            rayCounts[index],
            member ?? groupToUpdate[0],
          ),
          array_group_id: groupToUpdate[0].array_group_id,
          array_index: index,
          array_power_basis: arrayPowerBasis,
        }
      })
      onApply(updated)
      onOpenChange(false)
      return
    }

    const createPerFace = mode === 'face'
      && !initialEmitter
      && faceGrouping === 'per_cad_face'
      && emitterCadFaceGroups.length > 1
    if (!createPerFace) {
      const emitterId = initialEmitter?.emitter_id ?? nextSpecId('emitter', existingIds)
      onApply([buildEmitter(
        emitterId,
        emitterFaceIds,
        Math.max(0, power),
        Math.max(1, Math.trunc(rayCount)),
      )])
      onOpenChange(false)
      return
    }

    const areas = emitterCadFaceGroups.map((faceIds) => faceIds.reduce(
      (sum, faceId) => sum + (scene?.mesh.face_areas_mm2[faceId] ?? 0),
      0,
    ))
    const rayWeights = powerMode === 'total' ? areas.map(() => 1) : areas
    const rayCounts = distributeIntegerBudget(rayCount, rayWeights)
    const allocatedIds = [...existingIds]
    const usedGroupIds = new Set(existingGroupIds)
    let groupNumber = 1
    while (usedGroupIds.has(`led_array_${String(groupNumber).padStart(3, '0')}`)) groupNumber += 1
    const groupId = `led_array_${String(groupNumber).padStart(3, '0')}`
    const emitters = emitterCadFaceGroups.map((faceIds, index) => {
      const emitterId = nextSpecId('emitter', allocatedIds)
      allocatedIds.push(emitterId)
      const emitterPower = powerMode === 'total' && arrayPowerBasis === 'total_array'
        ? Math.max(0, power) / emitterCadFaceGroups.length
        : Math.max(0, power)
      return {
        ...buildEmitter(emitterId, faceIds, emitterPower, rayCounts[index], null),
        array_group_id: groupId,
        array_index: index,
        array_power_basis: arrayPowerBasis,
      }
    })
    onApply(emitters)
    onOpenChange(false)
  }

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      floating
      title={
        initialEmitterGroup && initialEmitterGroup.length > 1
          ? `Edit LED Array ${initialEmitter?.array_group_id?.replace(/^led_array_0*/, '') || ''}`.trim()
          : initialEmitter
          ? `Edit ${rayObjectDisplayName('emitter', initialEmitter.emitter_id)}`
          : mode === 'face'
            ? 'CAD Surface Emitter'
            : mode === 'body'
              ? 'CAD Body Emitter'
            : 'Datum Plane Emitter'
      }
      help={
        mode === 'face'
          ? '현재 Viewer에서 선택한 triangle face를 실제 발광면으로 등록합니다.'
          : mode === 'body'
            ? '현재 Viewer에서 선택한 Component Body 전체 표면을 하나의 발광체로 등록합니다.'
          : 'CAD가 없는 공간에 좌표와 회전으로 가상 사각 발광면을 배치합니다.'
      }
      size="lg"
      onSubmit={handleApply}
      footer={
        <>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!canApply} onClick={handleApply}>
            {initialEmitter ? 'Save Emitter' : 'Add Emitter'}
          </Button>
        </>
      }
    >
      <div className="max-h-[66vh] space-y-4 overflow-y-auto pr-1">
        {mode === 'face' || mode === 'body' ? (
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3">
            <div className="text-sm font-semibold">
              {mode === 'body'
                ? `${initialEmitter ? 'Emitter Body' : 'Selected Body'} · Component ${emitterBodyComponentIds.length}개`
                : `${initialEmitter ? 'Emitter faces' : 'Selected faces'}${emitterCadFaceCount > 0 ? ` · CAD 면 ${emitterCadFaceCount}개` : ''}`}
            </div>
            {mode === 'body' ? (
              <div className="mt-2 rounded-lg border border-blue-200 bg-blue-50/65 p-2.5">
                <Button
                  type="button"
                  variant="outline"
                  aria-pressed={emitterFaceSelectionArmed && emitterSelectionTarget === 'body'}
                  className="w-full"
                  onClick={() => {
                    const armed = emitterFaceSelectionArmed && emitterSelectionTarget === 'body'
                    actions.setEmitterSelectionTarget('body')
                    actions.setEmitterFaceSelectionArmed(!armed)
                  }}
                >
                  {emitterFaceSelectionArmed && emitterSelectionTarget === 'body'
                    ? 'Body 선택 모드 종료'
                    : '뷰어에서 CAD Body 선택'}
                </Button>
                <div className="mt-2 text-xs font-medium text-muted-foreground">
                  {emitterFaceSelectionArmed && emitterSelectionTarget === 'body'
                    ? '클릭 추가 · Shift+클릭 해제'
                    : emitterBodyComponentIds.length > 0
                      ? `Component ${emitterBodyComponentIds.length}개 선택 완료`
                      : '버튼을 누르고 Viewer에서 Body를 선택하세요'}
                </div>
              </div>
            ) : (
              <div className="mt-2">
                <ViewerFacePickControl
                  armed={emitterFaceSelectionArmed}
                  assigned={emitterCadFaceCount > 0}
                  kind="surface"
                  cadFaceCount={emitterCadFaceCount}
                  onToggle={() => {
                    if (emitterFaceSelectionArmed) {
                      actions.setEmitterFaceSelectionArmed(false)
                      return
                    }
                    actions.setEmitterSelectionTarget('surface')
                    actions.setEmitterFaceSelectionArmed(true)
                  }}
                />
                {initialEmitterGroup && initialEmitterGroup.length > 1 ? (
                  <div className="mt-2 rounded-lg border border-border bg-background/55 px-3 py-2 text-xs text-muted-foreground">
                    기존 LED {initialEmitterGroup.length}개 · 선택한 CAD Face 기준으로 배열을 다시 구성합니다.
                  </div>
                ) : null}
              </div>
            )}
            {mode === 'face' && !initialEmitter && emitterCadFaceCount > 1 ? (
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <label className={fieldLabelClassName}>
                  <span>Emitter grouping</span>
                  <select
                    className={inputClassName}
                    aria-label="Emitter grouping"
                    value={faceGrouping}
                    onChange={(event) => setFaceGrouping(event.currentTarget.value as FaceEmitterGrouping)}
                  >
                    <option value="combined">Combined Faces</option>
                    <option value="per_cad_face">LED per Face</option>
                  </select>
                </label>
                {faceGrouping === 'per_cad_face' && powerMode === 'total' ? (
                  <label className={fieldLabelClassName}>
                    <span>Power basis</span>
                    <select
                      className={inputClassName}
                      aria-label="LED array power basis"
                      value={arrayPowerBasis}
                      onChange={(event) => setArrayPowerBasis(event.currentTarget.value as ArrayPowerBasis)}
                    >
                      <option value="total_array">Total Array Power</option>
                      <option value="per_led">Power per LED</option>
                    </select>
                  </label>
                ) : null}
                {faceGrouping === 'per_cad_face' ? (
                  <div className="rounded-lg border border-blue-200 bg-blue-50/65 px-3 py-2 text-xs leading-5 text-blue-950 dark:border-blue-900 dark:bg-blue-950/30 dark:text-blue-100 sm:col-span-2">
                    {emitterCadFaceGroups.length}개의 CAD Face를 각각 독립 Emitter와 Aim으로 생성합니다. 입력 Ray 수는 전체 LED에 나누어 배정됩니다.
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : (
          <>
            <ViewerFacePickControl
              armed={datumFacePickArmed}
              assigned={datumFaceAssigned}
              kind="datum"
              onToggle={() =>
                actions.setDatumFacePickArmed(!datumFacePickArmed)
              }
            />
            <VectorFields
              label="Emitter Center 좌표 (mm)"
              help="발광면의 중심 좌표입니다 (mm, CAD/Datum 원점 기준)."
              labels={['X', 'Y', 'Z']}
              ariaLabels={[
                'Emitter center X',
                'Emitter center Y',
                'Emitter center Z',
              ]}
              value={center}
              onChange={setCenter}
            />
            <VectorFields
              label="Emitter Rotation (deg)"
              help="발광면의 X/Y/Z축 기준 회전(도)입니다. 회전 후의 로컬 Z축이 발광 방향(normal)이 됩니다."
              labels={['X', 'Y', 'Z']}
              ariaLabels={[
                'Emitter rotation X',
                'Emitter rotation Y',
                'Emitter rotation Z',
              ]}
              value={rotation}
              onChange={setRotation}
            />
            <fieldset className="space-y-1.5">
              <legend className="flex items-center gap-1.5 text-sm font-semibold text-muted-foreground">
                Emitter Size (mm)
                <HelpTooltip label="Emitter Size 도움말">
                  발광면의 가로(Width)·세로(Height) 크기입니다 (mm).
                </HelpTooltip>
              </legend>
              <div className="grid grid-cols-2 gap-2">
                <NumberField
                  label="Width (mm)"
                  ariaLabel="Emitter width (mm)"
                  value={width}
                  min={0.001}
                  onChange={setWidth}
                />
                <NumberField
                  label="Height (mm)"
                  ariaLabel="Emitter height (mm)"
                  value={height}
                  min={0.001}
                  onChange={setHeight}
                />
              </div>
            </fieldset>
          </>
        )}

        <EmitterAimEditor aim={aim} defaultCenter={defaultAimCenter} onChange={setAim} />
        <div className="grid gap-2 sm:grid-cols-2">
          <label className={fieldLabelClassName}>
            <span className="flex items-center gap-1.5">
              Power mode
              <HelpTooltip label="Power mode 도움말">
                SET luminance: 완제품 화면 휘도(nit)를 입력하면 선택한 발광면
                면적으로 Lambertian 등가 총광속을 자동 계산합니다.{' '}
                Total power: 발광면 전체의 총 광속(lm)을 지정합니다. Power
                per area: 단위 면적당 광속(lm/m²)을 지정해, 발광면 크기에
                따라 총 광량이 자동으로 계산됩니다.
              </HelpTooltip>
            </span>
            <select
              className={inputClassName}
              aria-label="Emitter power mode"
              value={powerMode}
              onChange={(event) =>
                setPowerMode(event.currentTarget.value as EmitterPowerMode)
              }
            >
              <option value="set_luminance">SET luminance (nit)</option>
              <option value="total">Total power</option>
              <option value="power_per_area">Power per area</option>
            </select>
          </label>
          {powerMode === 'set_luminance' ? (
            <NumberField
              label="SET luminance (nit)"
              ariaLabel="SET luminance (nit)"
              value={luminanceNit}
              min={0}
              onChange={setLuminanceNit}
              description="완제품 화면 기준 휘도입니다. 선택한 Emitter 면적에 비례해 총광속을 자동 환산합니다."
            />
          ) : powerMode === 'total' ? (
            <NumberField
              label={initialEmitterGroup?.length && initialEmitterGroup.length > 1 && arrayPowerBasis === 'per_led'
                ? 'Power per LED (lm)'
                : 'Total power (lm)'}
              value={power}
              min={0}
              onChange={setPower}
              description="발광면 전체에서 방출하는 총 광속입니다."
            />
          ) : (
            <NumberField
              label="Power density (lm/m²)"
              value={powerDensity}
              min={0}
              onChange={setPowerDensity}
              description="단위 면적당 방출 광속입니다. 발광면 크기(Width×Height)를 곱한 값이 총 광속이 됩니다."
            />
          )}
          {initialEmitterGroup?.length && initialEmitterGroup.length > 1 && powerMode === 'total' ? (
            <label className={fieldLabelClassName}>
              <span>Power basis</span>
              <select
                className={inputClassName}
                aria-label="LED array power basis"
                value={arrayPowerBasis}
                onChange={(event) => setArrayPowerBasis(event.currentTarget.value as ArrayPowerBasis)}
              >
                <option value="total_array">Total Array Power</option>
                <option value="per_led">Power per LED</option>
              </select>
            </label>
          ) : null}
          {powerMode === 'set_luminance' ? (
            <div className="rounded-lg border border-blue-200 bg-blue-50/65 p-2.5 text-xs leading-5 text-blue-950 dark:border-blue-900 dark:bg-blue-950/30 dark:text-blue-100 sm:col-span-2">
              <div className="font-semibold">SET luminance conversion</div>
              <div>
                Emitter area {emitterAreaMm2.toLocaleString(undefined, { maximumFractionDigits: 2 })} mm²
                {' · '}πL {luminancePowerDensity.toLocaleString(undefined, { maximumFractionDigits: 3 })} lm/m²
                {' · '}Total flux {luminanceTotalFlux.toLocaleString(undefined, { maximumFractionDigits: 6 })} lm
              </div>
              <div className="text-blue-800/80 dark:text-blue-200/75">
                Lambertian 등가 환산값이며, 선택 영역이 작아지면 총광속도 면적에 비례해 감소합니다.
              </div>
            </div>
          ) : null}
          <NumberField
            label="Emitter rays"
            value={rayCount}
            min={1}
            step={1000}
            onChange={setRayCount}
            description="시뮬레이션에 사용할 ray 샘플 개수입니다. 많을수록 결과가 정밀해지지만 계산 시간이 늘어납니다."
          />
          <label className={fieldLabelClassName}>
            <span className="flex items-center gap-1.5">
              Direction distribution
              <HelpTooltip label="Direction distribution 도움말">
                {aim.enabled
                  ? aim.mode === 'sphere'
                    ? '균일: 지정 영역의 입체각에 균일하게 발광합니다. Lambertian: 중심축의 전방 반구에서 cosine 분포. Gaussian: 중심축에서 sigma에 따른 각도 세기 분포. 입력 광량 전체를 지정 각도 영역에 배분합니다.'
                    : '균일: Target 면적에 균일하게 도착합니다. Lambertian / Gaussian: 광원 법선과 방출 방향을 기준으로 각도 분포를 적용하고 Target을 향하는 광선만 사용합니다. 입력 광량 전체를 Target 영역에 배분합니다.'
                  : '발광 방향의 각도 분포입니다. Lambertian: cosine 가중 확산광. Isotropic: 반구 전체에 균일 분포. Gaussian: normal 방향을 중심으로 좁게 퍼지는 지향성 광원.'}
              </HelpTooltip>
            </span>
            <select
              className={inputClassName}
              aria-label="Emitter direction distribution"
              value={aim.enabled ? aim.distribution : distribution}
              onChange={(event) => {
                if (aim.enabled) setAim({ ...aim, distribution: event.currentTarget.value as typeof aim.distribution })
                else setDistribution(event.currentTarget.value as EmitterDistribution)
              }}
            >
              {aim.enabled ? <option value={aim.mode === 'sphere' ? 'uniform_solid_angle' : 'uniform_target_area'}>{aim.mode === 'sphere' ? '균일 · 입체각' : '균일 · Target 면적'}</option> : null}
              <option value="lambertian">Lambertian</option>
              {!aim.enabled ? <option value="isotropic">Isotropic</option> : null}
              <option value="gaussian">Gaussian</option>
            </select>
          </label>
          {(aim.enabled ? aim.distribution : distribution) === 'gaussian' ? (
            <NumberField
              label="Gaussian sigma (deg)"
              ariaLabel="Emitter Gaussian sigma (deg)"
              value={aim.enabled ? aim.gaussian_sigma_deg ?? 12 : sigma}
              min={0.1}
              onChange={(value) => aim.enabled ? setAim({ ...aim, gaussian_sigma_deg: value }) : setSigma(value)}
              description={aim.enabled && aim.mode === 'sphere'
                ? 'Gaussian 각도 세기 분포의 sigma(도)입니다. 작을수록 Sphere 중심축으로 집중됩니다.'
                : 'Gaussian 분포의 sigma(도)입니다. 작을수록 광원 normal 방향으로 집중됩니다.'}
            />
          ) : null}
        </div>
        <fieldset className="space-y-1.5">
          <legend className="flex items-center gap-1.5 text-sm font-semibold text-muted-foreground">
            Emitter Direction
            <HelpTooltip label="Emitter Direction 도움말">
              {aim.enabled && aim.mode !== 'sphere' && aim.distribution !== 'uniform_target_area'
                ? 'Forward는 기본 법선, Reverse는 반대 법선을 기준으로 분포를 적용합니다. Both Sides는 앞·뒤 대칭 분포에서 Target을 향하는 광선만 사용합니다. Target 위치에 따라 양쪽 기여는 달라지며, 입력 총광량과 Ray 수는 유지됩니다.'
                : 'Forward는 기본 화살표 방향, Reverse는 반대 방향입니다. Both Sides는 입력한 총광량과 Ray 수를 유지하면서 앞·뒤 양쪽으로 대칭 방출합니다.'}
            </HelpTooltip>
          </legend>
          <div className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-muted/25 p-1">
            {([
              ['forward', 'Forward'],
              ['reverse', 'Reverse'],
              ['both', 'Both Sides'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                disabled={aim.enabled && (aim.mode === 'sphere' || aim.distribution === 'uniform_target_area')}
                className={cn(
                  'rounded-md px-2 py-1.5 text-sm font-medium transition-colors disabled:opacity-50',
                  emissionDirection === value
                    ? 'bg-primary text-primary-foreground'
                    : 'hover:bg-muted',
                )}
                onClick={() => setEmissionDirection(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </fieldset>
      </div>
    </AppDialog>
  )
}

function ReceiverCenterCoordinates({ center, rotation }: { center: Vec3; rotation: Vec3 }) {
  const coordinateInput = useRef<HTMLTextAreaElement>(null)
  const [copyFeedback, setCopyFeedback] = useState<{ value: string; message: string } | null>(null)
  const coordinates = center.map(coordinate => coordinate.toFixed(4)).join(', ')
  const angles = rotation.map(angle => angle.toFixed(4)).join(', ')
  const value = `XYZ (mm): ${coordinates}\nTilt XYZ (°): ${angles}`
  const copy = async () => {
    let message = '복사됨'
    try {
      await navigator.clipboard.writeText(value)
    } catch {
      coordinateInput.current?.focus()
      coordinateInput.current?.select()
      try {
        if (!document.execCommand?.('copy')) message = 'Ctrl+C로 복사'
      } catch {
        message = 'Ctrl+C로 복사'
      }
    }
    setCopyFeedback({ value, message })
  }

  return <div className="min-w-0 space-y-0.5 text-xs">
    <div className="flex flex-wrap items-center gap-1">
      <span>수광면 중심 · CAD X/Y/Z (mm)</span>
      <HelpTooltip label="Receiver 중심 좌표 도움말">도면 원점 (0, 0, 0) 기준의 실제 수광면 중심입니다. 거리와 오프셋이 반영됩니다. Tilt XYZ는 일반 Receiver의 절대 회전각입니다. Normal Flip은 별도 설정입니다.</HelpTooltip>
      <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5" onClick={() => void copy()}>좌표·각도 복사</Button>
      {copyFeedback?.value === value ? <span role="status">{copyFeedback.message}</span> : null}
    </div>
    <textarea ref={coordinateInput} aria-label="Receiver 좌표와 Tilt XYZ" className="block w-full min-w-0 resize-none bg-transparent font-mono text-xs leading-4" rows={2} value={value} readOnly />
  </div>
}

function ReceiverDialog({
  open,
  mode,
  scene,
  cameraFrame,
  existingIds,
  initialReceiver,
  onOpenChange,
  onApply,
}: {
  open: boolean
  mode: ReceiverCreationMode
  scene?: ScenePayload
  cameraFrame: ViewerCameraFrame | null
  existingIds: string[]
  initialReceiver?: ReceiverSpec | null
  onOpenChange(open: boolean): void
  onApply(receiver: ReceiverSpec): void
}) {
  const defaultCenter = useMemo(() => sceneCenter(scene), [scene])
  const [viewAngles, setViewAngles] = useState<ReceiverViewAngles>(defaultReceiverView)
  const transforms = useWorkspaceStore(workspaceSelectors.transformRules)
  const [displayName, setDisplayName] = useState('')
  const [center, setCenter] = useState<Vec3>(defaultCenter)
  const [rotation, setRotation] = useState<Vec3>([0, 0, 0])
  const [width, setWidth] = useState(receiverDefaultSizeMm)
  const [height, setHeight] = useState(receiverDefaultSizeMm)
  const [resolutionX, setResolutionX] = useState(80)
  const [resolutionY, setResolutionY] = useState(24)
  const [pixelSize, setPixelSize] = useState(
    receiverDefaultSizeMm / Math.sqrt(80 * 24),
  )
  const [acceptance, setAcceptance] = useState(90)
  const [viewDistance, setViewDistance] = useState(
    currentViewDefaultDistanceMm,
  )
  const [positionOffset, setPositionOffset] = useState<Vec3>([0, 0, 0])
  const [distanceReference, setDistanceReference] = useState<'set_bounds' | 'leak_point'>('set_bounds')
  const [tilt, setTilt] = useState<Vec3>([0, 0, 0])
  const [capturedFrame, setCapturedFrame] =
    useState<ViewerCameraFrame | null>(null)
  const [normalFlip, setNormalFlip] = useState(false)
  const [pathGuidancePercent, setPathGuidancePercent] = useState<number | null>(null)
  const [datumFaceAssigned, setDatumFaceAssigned] = useState(false)
  const [receiverSourceFaceIds, setReceiverSourceFaceIds] =
    useState<number[]>([])
  const cameraFrameRef = useRef(cameraFrame)
  const actions = useWorkspaceStore(workspaceSelectors.actions)
  const datumFacePickArmed = useWorkspaceStore(
    workspaceSelectors.datumFacePickArmed,
  )
  const datumFacePickResult = useWorkspaceStore(
    workspaceSelectors.datumFacePickResult,
  )

  useEffect(() => {
    cameraFrameRef.current = cameraFrame
  }, [cameraFrame])

  useEffect(() => {
    if (!open) return
    const initialDistance =
      initialReceiver?.view_distance_mm ?? (mode === 'view_angle' ? 3 : currentViewDefaultDistanceMm)
    setViewAngles(initialReceiver?.view_angles ?? { ...defaultReceiverView })
    setDistanceReference(initialReceiver?.view_distance_reference ?? 'set_bounds')
    setDisplayName(initialReceiver?.display_name ?? '')
    setCenter(
      initialReceiver?.base_center ??
        initialReceiver?.center ??
        (mode === 'view_angle' && scene ? getLeakPreviewBounds(scene, transforms).center : defaultCenter),
    )
    setRotation(
      rotationFromPlaneAxes(
        initialReceiver?.u_axis ?? null,
        initialReceiver?.v_axis ?? null,
        initialReceiver?.normal ?? null,
      ),
    )
    setWidth(initialReceiver?.width_mm ?? receiverDefaultSizeMm)
    setHeight(initialReceiver?.height_mm ?? receiverDefaultSizeMm)
    setResolutionX(initialReceiver?.resolution[0] ?? 80)
    setResolutionY(initialReceiver?.resolution[1] ?? 24)
    const initialResolution = initialReceiver?.resolution ?? [80, 24]
    const initialWidth = initialReceiver?.width_mm ?? receiverDefaultSizeMm
    const initialHeight = initialReceiver?.height_mm ?? receiverDefaultSizeMm
    setPixelSize(
      Math.sqrt(
        (initialWidth / initialResolution[0]) *
          (initialHeight / initialResolution[1]),
      ),
    )
    setAcceptance(initialReceiver?.acceptance_angle_deg ?? 90)
    setViewDistance(initialDistance)
    setPositionOffset(initialReceiver?.position_offset_mm ?? [0, 0, 0])
    setTilt(initialReceiver?.tilt_xyz_deg ?? [0, 0, 0])
    setNormalFlip(initialReceiver?.normal_flip ?? (mode !== 'view_angle'))
    setPathGuidancePercent(initialReceiver?.path_guidance_percent ?? null)
    setDatumFaceAssigned(Boolean(initialReceiver))
    const initialSourceFaceIds = initialReceiver?.source_face_indices ?? []
    setReceiverSourceFaceIds(initialSourceFaceIds)
    if (mode === 'datum_plane') {
      actions.setSelectedFaceIds(initialSourceFaceIds)
    }
    if (mode === 'current_view' && initialReceiver) {
      const normal = initialReceiver.base_normal ?? initialReceiver.normal
      const uAxis = initialReceiver.base_u_axis ?? initialReceiver.u_axis
      const vAxis = initialReceiver.base_v_axis ?? initialReceiver.v_axis
      const baseCenter = initialReceiver.base_center ?? initialReceiver.center
      setCapturedFrame(
        uAxis && vAxis
          ? {
              target: [
                baseCenter[0] + normal[0] * initialDistance,
                baseCenter[1] + normal[1] * initialDistance,
                baseCenter[2] + normal[2] * initialDistance,
              ],
              normal: [...normal],
              uAxis: [...uAxis],
              vAxis: [...vAxis],
            }
          : cameraFrameRef.current,
      )
    } else {
      setCapturedFrame(cameraFrameRef.current)
    }
  }, [
    actions,
    defaultCenter,
    scene,
    transforms,
    initialReceiver,
    mode,
    open,
  ])

  // A face picked in the viewer lands here as {center, normal} - reuse it
  // as the base placement and rotation, the same way typing a face's own
  // coordinates by hand would. Consumed once, then cleared.
  useEffect(() => {
    if (!open || mode !== 'datum_plane' || !datumFacePickResult) return
    const { center: pickedCenter, normal: pickedNormal } =
      datumFacePickResult
    const nextCenter: Vec3 = [pickedCenter.x, pickedCenter.y, pickedCenter.z]
    const normalVector: Vec3 = [pickedNormal.x, pickedNormal.y, pickedNormal.z]
    const aligned = {
      normal: normalVector,
      ...axesFromNormal(normalVector),
    }
    setCenter(nextCenter)
    setRotation(
      rotationFromPlaneAxes(
        aligned.uAxis,
        aligned.vAxis,
        aligned.normal,
      ),
    )
    // Receiver FRONT is always read from the arrow tail toward its tip.
    // Keeping the flip enabled makes that trace direction match the Viewer
    // direction used above while +X remains right and +Y remains up.
    setNormalFlip(true)
    setDatumFaceAssigned(true)
    setReceiverSourceFaceIds(datumFacePickResult.faceIds)
    actions.setDatumFacePickResult(null)
  }, [actions, mode, open, datumFacePickResult])

  useEffect(() => {
    if (open) return
    actions.setDatumFacePickArmed(false)
  }, [actions, open])

  const anglePlan = useMemo(() => {
    try { return { count: receiverViewAnglePairs(viewAngles).length, error: null } }
    catch (error) { return { count: 0, error: error instanceof Error ? error.message : String(error) } }
  }, [viewAngles])
  const canApply = mode === 'view_angle' ? Boolean(scene) && !anglePlan.error : mode === 'datum_plane' || capturedFrame !== null
  const isLeakPreviewReceiver =
    initialReceiver?.reference_mode === 'leak_preview_candidate' && mode !== 'view_angle'
  const updatePixelSizeFromResolution = (
    nextResolutionX: number,
    nextResolutionY: number,
  ) => {
    const columns = Math.max(1, Math.trunc(nextResolutionX))
    const rows = Math.max(1, Math.trunc(nextResolutionY))
    setPixelSize(
      Math.sqrt(
        (Math.max(0.001, width) / columns) *
          (Math.max(0.001, height) / rows),
      ),
    )
  }
  const updateResolutionFromPixelSize = (nextPixelSize: number) => {
    const pitch = Math.max(0.001, nextPixelSize)
    setPixelSize(pitch)
    setResolutionX(Math.max(1, Math.round(width / pitch)))
    setResolutionY(Math.max(1, Math.round(height / pitch)))
  }
  const previewReceiver = useMemo(() => {
    if (!open || (mode === 'view_angle' && anglePlan.error)) return null
    const datumAxes = planeAxesFromRotation(rotation)
    const datumCenter: Vec3 = isLeakPreviewReceiver
      ? [
          center[0] - datumAxes.normal[0] * Math.max(0.001, viewDistance),
          center[1] - datumAxes.normal[1] * Math.max(0.001, viewDistance),
          center[2] - datumAxes.normal[2] * Math.max(0.001, viewDistance),
        ]
      : center
    const receiver =
      mode === 'view_angle' && scene
        ? createViewAngleReceiver(initialReceiver?.receiver_id ?? '__placement_preview_receiver__', scene, center, viewAngles, viewDistance, transforms, positionOffset, distanceReference)
        : mode === 'current_view' && capturedFrame
        ? createCurrentViewReceiver(
            initialReceiver?.receiver_id ??
              '__placement_preview_receiver__',
            capturedFrame,
            Math.max(0.001, viewDistance),
            positionOffset,
            tilt,
          )
        : createDatumReceiver(
            initialReceiver?.receiver_id ??
              '__placement_preview_receiver__',
            datumCenter,
            rotation,
            positionOffset,
          )
    return {
      ...receiver,
      width_mm: Math.max(0.001, width),
      height_mm: Math.max(0.001, height),
      normal_flip: normalFlip,
      enabled: initialReceiver?.enabled ?? true,
    }
  }, [
    anglePlan.error,
    viewAngles,
    scene,
    transforms,
    capturedFrame,
    center,
    height,
    initialReceiver,
    isLeakPreviewReceiver,
    mode,
    normalFlip,
    open,
    positionOffset,
    rotation,
    tilt,
    viewDistance,
    distanceReference,
    width,
  ])

  useEffect(() => {
    actions.setPlacementPreviewReceiver(previewReceiver)
  }, [actions, previewReceiver])

  const pointReceiverInsideSetBounds = useMemo(() => {
    if (distanceReference !== 'leak_point' || !previewReceiver || !scene) return false
    const bounds = getLeakPreviewBounds(scene, transforms)
    const outward = previewReceiver.normal.map(value => -value)
    let clearance = Infinity
    for (const x of [bounds.minimum[0], bounds.maximum[0]]) for (const y of [bounds.minimum[1], bounds.maximum[1]]) for (const z of [bounds.minimum[2], bounds.maximum[2]]) {
      const corner = [x,y,z]
      clearance = Math.min(clearance, previewReceiver.center.reduce((sum,value,i) => sum + (value-corner[i])*outward[i], 0))
    }
    return clearance < 0
  }, [distanceReference, previewReceiver, scene, transforms])

  useEffect(
    () => () => actions.setPlacementPreviewReceiver(null),
    [actions],
  )

  const poseRotation = previewReceiver &&
    (mode === 'view_angle' || initialReceiver?.reference_mode === 'leak_preview_candidate')
    ? rotationFromPlaneAxes(previewReceiver.u_axis, previewReceiver.v_axis, previewReceiver.normal)
    : null
  const viewRotation = mode === 'view_angle' ? poseRotation : null

  const handleApply = (saveAs = false, saveAsDatum = false) => {
    if (!canApply) return
    const receiverId =
      saveAs ? nextSpecId('receiver', existingIds) :
      initialReceiver?.receiver_id ?? nextSpecId('receiver', existingIds)
    const datumAxes = planeAxesFromRotation(rotation)
    const datumCenter: Vec3 = isLeakPreviewReceiver
      ? [
          center[0] - datumAxes.normal[0] * Math.max(0.001, viewDistance),
          center[1] - datumAxes.normal[1] * Math.max(0.001, viewDistance),
          center[2] - datumAxes.normal[2] * Math.max(0.001, viewDistance),
        ]
      : center
    const receiver =
      saveAsDatum && previewReceiver && viewRotation
        ? {
            ...createDatumReceiver(receiverId, previewReceiver.center, viewRotation),
            center: previewReceiver.center,
            normal: previewReceiver.normal,
            u_axis: previewReceiver.u_axis,
            v_axis: previewReceiver.v_axis,
          }
        : mode === 'view_angle' && scene
        ? createViewAngleReceiver(receiverId, scene, center, viewAngles, viewDistance, transforms, positionOffset, distanceReference)
        : mode === 'current_view' && capturedFrame
        ? createCurrentViewReceiver(
            receiverId,
            capturedFrame,
            Math.max(0.001, viewDistance),
            positionOffset,
            tilt,
          )
        : createDatumReceiver(
            receiverId,
            datumCenter,
            rotation,
            positionOffset,
          )
    onApply({
      ...(saveAsDatum ? {} : initialReceiver),
      ...receiver,
      path_guidance_percent: pathGuidancePercent,
      ...(!saveAsDatum && initialReceiver?.reference_mode === 'leak_preview_candidate' && mode === 'view_angle'
        ? { reference_mode: 'leak_preview_candidate' } : {}),
      source_face_indices:
        mode === 'datum_plane' ? receiverSourceFaceIds : [],
      display_name:
        (saveAs && displayName.trim() === initialReceiver?.display_name?.trim()
          ? `${displayName.trim()} copy` : displayName.trim()) ||
        rayObjectDisplayName('receiver', receiverId),
      width_mm: Math.max(0.001, width),
      height_mm: Math.max(0.001, height),
      resolution: [
        Math.max(1, Math.trunc(resolutionX)),
        Math.max(1, Math.trunc(resolutionY)),
      ],
      acceptance_angle_deg: Math.max(0.1, Math.min(180, acceptance)),
      normal_flip: normalFlip,
      enabled: initialReceiver?.enabled ?? true,
      ...(isLeakPreviewReceiver
        ? {
            reference_mode: 'leak_preview_candidate',
            view_distance_mm: Math.max(0.001, viewDistance),
            base_center: [...center] as Vec3,
            base_u_axis: [...datumAxes.uAxis] as Vec3,
            base_v_axis: [...datumAxes.vAxis] as Vec3,
            base_normal: [...datumAxes.normal] as Vec3,
          }
        : {}),
    })
    onOpenChange(false)
  }

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      floating
      title={
        initialReceiver
          ? `Edit ${rayObjectDisplayName(
              'receiver',
              initialReceiver.receiver_id,
              initialReceiver.display_name,
            )}`
          : mode === 'view_angle'
            ? '시야각 Receiver'
            : mode === 'current_view'
            ? 'Current View Receiver'
            : 'Datum Plane Receiver'
      }
      help={
        mode === 'view_angle'
          ? '기준 방향과 좌우·상하 각도로 수광면을 배치합니다. Leak Point 기준은 저장된 검출점을 0mm로 삼고, 세트 외부 기준은 전체 CAD 경계 바깥에 배치합니다. 주변 범위가 있으면 각도별로 독립 실행합니다. 일반 Receiver로 저장하면 입력한 중심 각도의 수광면 하나를 고정 배치로 복사합니다.'
          : mode === 'current_view'
          ? '현재 3D Viewer의 카메라 위치와 방향을 기준으로 Receiver를 생성합니다. Save As는 편집 중인 설정을 새 Receiver로 추가합니다.'
          : 'CAD Face 또는 중심 좌표와 Receiver Tilt로 사각 수광면을 배치합니다. Save As는 편집 중인 설정을 새 Receiver로 추가합니다.'
      }
      size="lg"
      onSubmit={() => handleApply()}
      footer={
        <>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          {initialReceiver ? <Button variant="outline" disabled={!canApply} onClick={() => handleApply(true)}>
            Save As
          </Button> : null}
          {mode === 'view_angle' ? <Button variant="outline" disabled={!canApply || !viewRotation} onClick={() => handleApply(true, true)}>
            일반 Receiver로 저장
          </Button> : null}
          <Button disabled={!canApply} onClick={() => handleApply()}>
            {initialReceiver ? 'Save Receiver' : 'Add Receiver'}
          </Button>
        </>
      }
    >
      <div className="max-h-[66vh] space-y-4 overflow-y-auto pr-1">
        <label className={fieldLabelClassName}>
          <span className="flex items-center gap-1.5">
            Receiver name
            <HelpTooltip label="Receiver name 도움말">
              결과·리스트에 표시할 이 Receiver의 이름입니다.
            </HelpTooltip>
          </span>
          <input
            className={inputClassName}
            aria-label="Receiver name"
            value={displayName}
            placeholder="Receiver 1"
            onChange={(event) => setDisplayName(event.currentTarget.value)}
          />
        </label>
        {previewReceiver && poseRotation ? (
          <ReceiverCenterCoordinates center={previewReceiver.center} rotation={poseRotation} />
        ) : null}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={pathGuidancePercent !== null} onChange={event => setPathGuidancePercent(event.currentTarget.checked ? 50 : null)} />
            경로 유도
          </label>
          <HelpTooltip label="Receiver 경로 유도 도움말">저장 경로가 있으면 재사용합니다. 경로가 없으면 해석 시작 시 짧은 역추적으로 찾으며, 경로를 찾지 못하면 기본 발사로 진행합니다. 발사 확률 차이는 광량 가중치로 보정합니다. 활성 Receiver 한 개와 Minimum energy 0 또는 Russian Roulette가 필요합니다.</HelpTooltip>
          {pathGuidancePercent !== null ? (
            <label className="flex items-center gap-1.5">
              유도 비중 (%)
              <NumberInput className="h-7 w-14 rounded-lg border border-input bg-background px-2"
                value={pathGuidancePercent} min={1} max={95} step={1} decimals={0}
                onValueChange={value => setPathGuidancePercent(Math.max(1, Math.min(95, value)))} />
            </label>
          ) : null}
        </div>
        {mode === 'datum_plane' ? <>
        <ViewerFacePickControl
          armed={datumFacePickArmed}
          assigned={datumFaceAssigned}
          kind="datum"
          onToggle={() =>
            actions.setDatumFacePickArmed(!datumFacePickArmed)
          }
        />
        <div className="rounded-lg border border-blue-200 bg-blue-50/65 p-2.5 dark:border-blue-900/70 dark:bg-blue-950/30">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0 text-xs leading-5 text-muted-foreground">
              Heatmap 좌표 = 3D Viewer의 빨간 X+ · 녹색 Y+ 축
            </div>
            <HelpTooltip label="Receiver Heatmap 좌표 도움말">
              3D Viewer에 표시되는 Receiver의 빨간 X+와 녹색 Y+가 Heatmap의
              오른쪽과 위쪽에 각각 대응합니다. Receiver Tilt를 변경하면 면과
              로컬 X/Y 축이 함께 회전합니다.
            </HelpTooltip>
          </div>
        </div>
        <VectorFields
          label="Receiver Center 좌표 (mm)"
          help="수광면의 중심 좌표입니다 (mm)."
          labels={['X', 'Y', 'Z']}
          ariaLabels={[
            'Receiver center X',
            'Receiver center Y',
            'Receiver center Z',
          ]}
          value={center}
          decimals={1}
          onChange={setCenter}
        />
        {isLeakPreviewReceiver ? (
          <NumberField
            label="Receiver Distance (mm)"
            value={viewDistance}
            min={0.001}
            step={0.01}
            decimals={1}
            onChange={setViewDistance}
          />
        ) : null}
        <VectorFields
          label="Receiver Offset (mm)"
          help="Center 좌표에 추가하는 이동값입니다 (mm)."
          labels={['X', 'Y', 'Z']}
          ariaLabels={[
            'Receiver offset X',
            'Receiver offset Y',
            'Receiver offset Z',
          ]}
          value={positionOffset}
          decimals={1}
          onChange={setPositionOffset}
        />
        <VectorFields
          label="Receiver Tilt (deg)"
          help="Receiver 면과 로컬 X/Y 좌표축을 X/Y/Z 기준으로 함께 회전합니다. 면 안에서 X/Y 방향만 돌리려면 면의 normal 방향에 해당하는 축의 Tilt 값을 조정하세요."
          labels={['X', 'Y', 'Z']}
          ariaLabels={[
            'Receiver tilt X',
            'Receiver tilt Y',
            'Receiver tilt Z',
          ]}
          value={rotation}
          onChange={setRotation}
        />
        </> : mode === 'view_angle' ? <div className="space-y-4">
          <label className={fieldLabelClassName}><span>기준 방향</span><select aria-label="Receiver 시야각 기준 방향" className={inputClassName} value={viewAngles.axis} onChange={(event) => setViewAngles({ ...viewAngles, axis: event.currentTarget.value as ReceiverViewAngles['axis'] })}>{receiverViewDirections.map(([axis, label]) => <option key={axis} value={axis}>{label}</option>)}</select></label>
          <div className="grid grid-cols-2 gap-x-2 gap-y-4">{([['horizontal_deg','좌우 시야각 (°)',-90,90],['vertical_deg','상하 시야각 (°)',-90,90],['range_deg','주변 범위 (±°)',0,10],['step_deg','각도 간격 (°)',.1,90]] as const).map(([key,label,min,max]) => <NumberField key={key} label={label} ariaLabel={`Receiver ${label}`} value={viewAngles[key]} min={min} max={max} decimals={1} step={.1} onChange={(value) => setViewAngles({ ...viewAngles, [key]: Math.max(min,Math.min(max,value)) })} />)}</div>
          <div className="flex items-center justify-between gap-1"><span className="flex items-center gap-1 text-xs">{anglePlan.count}개 각도<HelpTooltip label="Receiver 시야각 범위 도움말">Preview와 같은 평행 관찰 방향 규칙입니다. 후면 −Z에서 좌우 +는 +X, 상하 +는 +Y입니다. 범위는 두 축에 각각 적용하고 중심·끝점을 포함합니다. 각도마다 Receiver 한 개로 독립 실행하므로 총 계산량도 각도 수만큼 증가합니다. Preview 검사 수준·해상도·셀 반복은 정밀해석 조건에 적용되지 않습니다.</HelpTooltip></span><Button size="sm" variant="outline" onClick={() => { const preview = leakPreviewStore.getState(); setViewAngles({ axis: preview.directions[0] ?? 'neg_z', horizontal_deg: preview.observer.horizontal_deg, vertical_deg: preview.observer.vertical_deg, range_deg: preview.observer.range_deg, step_deg: preview.observer.step_deg }) }}>Preview 각도 가져오기</Button></div>
          {anglePlan.error ? <div role="alert" className="text-xs text-destructive">{anglePlan.error}</div> : null}
          {distanceReference === 'leak_point' ? <div className="flex items-center gap-1 text-xs">검출점 · CAD X/Y/Z (mm) · {center.map(value => value.toFixed(1)).join(' / ')}<HelpTooltip label="Receiver 검출점 좌표 도움말">저장된 검출점의 도면 원점 기준 좌표입니다. 검출점부터 수광면까지의 배치 거리는 관찰 방향을 따라 측정합니다.</HelpTooltip></div> : <VectorFields label="관찰 기준점 · CAD X/Y/Z (mm)" help="Receiver 중심을 투영할 도면 원점 기준 좌표입니다. 기본값은 변환된 전체 모델 중심입니다. 수광면은 이 지점에서 관찰 방향으로 투영해 CAD 경계 밖에 배치합니다." labels={['X','Y','Z']} ariaLabels={['Receiver target X','Receiver target Y','Receiver target Z']} value={center} decimals={1} onChange={setCenter} />}
          {initialReceiver?.reference_mode === 'leak_preview_candidate' ? <label className={fieldLabelClassName}><span className="flex items-center gap-1">거리 기준<HelpTooltip label="Receiver 거리 기준 도움말">Leak Point는 저장된 검출점을 0mm로 삼고 검출 방향으로 이동합니다. 세트 외부는 전체 CAD 경계 바깥의 여유 거리입니다. 기존 Receiver는 저장된 기준을 유지합니다. Leak Point는 내부 반사면일 수 있어 가까운 Receiver가 실제 외부 유출 광량을 뜻하지 않을 수 있습니다.</HelpTooltip></span><select aria-label="Receiver 거리 기준" className={inputClassName} value={distanceReference} onChange={event => {
            const reference = event.currentTarget.value as 'set_bounds' | 'leak_point'
            setDistanceReference(reference)
            if (reference === 'leak_point') {
              const point = initialReceiver.observer_reference_path?.at(-2)
              if (point) setCenter([...point])
              setPositionOffset([0,0,0])
            } else setViewDistance(value => Math.max(.001, value))
          }}><option value="set_bounds">세트 외부</option><option value="leak_point" disabled={!initialReceiver.observer_reference_path?.length}>Leak Point</option></select></label> : null}
          <NumberField label={distanceReference === 'leak_point' ? '검출점 기준 이동 (mm)' : 'CAD 경계 이격 (mm)'} ariaLabel={distanceReference === 'leak_point' ? 'Receiver Leak Point 거리' : 'Receiver 시야각 외부 여유'} description={distanceReference === 'leak_point' ? '검출점에서 관찰 방향으로 이동하는 거리입니다. 0 mm에서는 검출면과 겹쳐 Ray가 집계되지 않을 수 있습니다.' : '관찰 방향의 전체 CAD 경계에서 수광면까지의 거리입니다. 시야각을 바꿔도 모델 밖에 배치합니다.'} value={viewDistance} min={distanceReference === 'leak_point' ? 0 : .001} decimals={1} step={.1} onChange={setViewDistance} />
          {distanceReference === 'leak_point' && viewDistance === 0 ? <div role="status" className="text-xs text-amber-700">0 mm · 검출면과 겹침</div> : null}
          {pointReceiverInsideSetBounds ? <div role="status" className="flex items-center gap-1 text-xs text-amber-700">전체 CAD 경계 안 · 외부 유출 여부 확인<HelpTooltip label="Receiver 외부 배치 확인 도움말">선택 관찰 방향의 전체 CAD 경계 상자보다 안쪽입니다. 실제 기구 내부라는 확정은 아니지만 Receiver가 빛이 외부로 나오기 전에 광선을 받을 수 있습니다. 검출점이 내부 반사면이면 실제 틈 바깥까지 거리를 늘려 확인하세요.</HelpTooltip></div> : null}
        </div> : (
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Camera className="size-3.5 text-primary" />
              {capturedFrame ? 'Receiver view captured' : 'Camera unavailable'}
            </div>
            <div className="mt-3 flex items-end gap-2">
              <div className="max-w-40 flex-1">
                <NumberField
                  label="View distance (mm)"
                  value={viewDistance}
                  min={0.001}
                  step={0.01}
                  decimals={1}
                  onChange={setViewDistance}
                  description="현재 Viewer의 시점 중심에서 카메라 방향으로 떨어진 Receiver 위치를 지정합니다."
                />
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!cameraFrame}
                onClick={() => setCapturedFrame(cameraFrame)}
              >
                <RefreshCw />
                Use Current Camera
              </Button>
            </div>
            {capturedFrame && previewReceiver?.base_center ? (
              <div className="mt-4 space-y-3 border-t border-primary/15 pt-3">
                <VectorFields
                  label="Center (mm)"
                  help="캡처한 카메라 기준으로 계산된 Receiver 중심 좌표입니다."
                  labels={[
                    'Receiver center X',
                    'Receiver center Y',
                    'Receiver center Z',
                  ]}
                  value={previewReceiver.center}
                  decimals={1}
                  onChange={(nextCenter) =>
                    setPositionOffset([
                      nextCenter[0] - previewReceiver.base_center![0],
                      nextCenter[1] - previewReceiver.base_center![1],
                      nextCenter[2] - previewReceiver.base_center![2],
                    ])
                  }
                />
                <VectorFields
                  label="Receiver Tilt (deg)"
                  help="캡처한 카메라 기준 Receiver 면과 X/Y 좌표축을 함께 회전합니다."
                  labels={['X', 'Y', 'Z']}
                  ariaLabels={[
                    'Receiver tilt X',
                    'Receiver tilt Y',
                    'Receiver tilt Z',
                  ]}
                  value={tilt}
                  onChange={setTilt}
                />
              </div>
            ) : null}
          </div>
        )}
        <fieldset className="space-y-1.5">
          <legend className="flex items-center gap-1.5 text-sm font-semibold text-muted-foreground">
            Receiver Size (mm)
            <HelpTooltip label="Receiver Size 도움말">
              수광면의 가로(Width)·세로(Height) 크기입니다 (mm).
            </HelpTooltip>
          </legend>
          <div className="grid grid-cols-2 gap-2">
            <NumberField
              label="Width (mm)"
              ariaLabel="Receiver width (mm)"
              value={width}
              min={0.001}
              step={0.01}
              decimals={1}
              onChange={setWidth}
            />
            <NumberField
              label="Height (mm)"
              ariaLabel="Receiver height (mm)"
              value={height}
              min={0.001}
              step={0.01}
              decimals={1}
              onChange={setHeight}
            />
          </div>
        </fieldset>
        <div className="grid grid-cols-[1.15fr_1fr_1fr] items-end gap-2">
          <NumberField
            label="Pixel Size (mm)"
            value={pixelSize}
            min={0.1}
            step={0.1}
            decimals={1}
            labelClassName="whitespace-nowrap"
            onChange={updateResolutionFromPixelSize}
            description="Square pixel target size. Entering a value automatically calculates Resolution X/Y. When resolution is edited, this shows the equivalent pixel size from the actual X/Y cell area."
          />
          <NumberField
            label="Resolution X"
            value={resolutionX}
            min={1}
            step={1}
            onChange={(value) => {
              setResolutionX(value)
              updatePixelSizeFromResolution(value, resolutionY)
            }}
            description="수광면을 가로로 몇 개의 Grid Cell로 나눠 Hit 분포(Heatmap)를 기록할지 지정합니다."
          />
          <NumberField
            label="Resolution Y"
            value={resolutionY}
            min={1}
            step={1}
            onChange={(value) => {
              setResolutionY(value)
              updatePixelSizeFromResolution(resolutionX, value)
            }}
            description="수광면을 세로로 몇 개의 Grid Cell로 나눠 Hit 분포(Heatmap)를 기록할지 지정합니다."
          />
        </div>
        <div className="grid grid-cols-1 gap-2">
          <NumberField
            label="Acceptance Angle (deg)"
            ariaLabel="Acceptance angle (deg)"
            value={acceptance}
            min={0.1}
            max={180}
            decimals={1}
            labelClassName="whitespace-nowrap"
            onChange={setAcceptance}
            description="이 각도보다 큰 입사각으로 도달한 ray는 수광 대상에서 제외합니다 (0=정면만, 180=모든 각도)."
          />
        </div>
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={normalFlip}
            onChange={(event) => setNormalFlip(event.currentTarget.checked)}
          />
          <span className="flex items-center gap-1.5">
            Flip receiving normal
            <HelpTooltip label="Flip receiving normal 도움말">
              Emitter의 Flip normal direction과 동일하게 Receiver가 빛을
              받는 방향과 3D Viewer 화살표 방향만 반대로 뒤집습니다.
              Receiver Width/Height와 X/Y 좌표축은 변경하지 않습니다.
            </HelpTooltip>
          </span>
        </label>
      </div>
    </AppDialog>
  )
}

function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return 'calculating'
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`
  const minutes = Math.floor(seconds / 60)
  const remainder = Math.round(seconds % 60)
  return `${minutes}m ${remainder}s`
}

function rayTracePhaseLabel(phase: string): string {
  switch (phase) {
    case 'queued': return 'Queued'
    case 'preparing': return 'Geometry preparation'
    case 'tracing': return 'Ray tracing'
    case 'aggregating': return 'Result aggregation'
    case 'serializing': return 'Result packaging'
    case 'stopping': return 'Stopping'
    case 'completed': return 'Completed'
    case 'stopped': return 'Stopped'
    case 'failed': return 'Failed'
    default: return phase
  }
}

function ConvergenceSparkline({ label, values }: { label: string; values: number[] }) {
  const maximum = Math.max(...values.filter(Number.isFinite), 0)
  const points = values.map((value, index) => {
    const x = values.length <= 1 ? 0 : index / (values.length - 1) * 100
    const y = maximum > 0 && Number.isFinite(value) ? 28 - value / maximum * 24 : 28
    return `${x},${y}`
  }).join(' ')
  return (
    <div className="rounded border border-border bg-background/40 p-1.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <svg viewBox="0 0 100 30" preserveAspectRatio="none" className="mt-1 h-10 w-full">
        <path d="M0 28 H100" className="stroke-border" strokeWidth="0.7" />
        <polyline points={points} fill="none" className="stroke-primary" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  )
}

export function RayTracingPanel({
  scene,
  cameraFrame,
  editRequest = null,
  autoConvergenceCancelToken = 0,
  batchRayTracingRunning = false,
  batchRayTracingProgress = 0,
  onOpenBatchRayTracing,
  onRunReceiverViewSweep,
  onOpenReceiverViewSweep,
  receiverViewSweepRunning = false,
  onEditRequestHandled,
  previewDiagnosticsRef,
}: RayTracingPanelProps) {
  const accelerationStructureId = useId()
  const [emitterMode, setEmitterMode] =
    useState<EmitterCreationMode | null>(null)
  const [receiverMode, setReceiverMode] =
    useState<ReceiverCreationMode | null>(null)
  const [editingEmitterId, setEditingEmitterId] =
    useState<string | null>(null)
  const [editingEmitterGroupId, setEditingEmitterGroupId] =
    useState<string | null>(null)
  const [editingReceiverId, setEditingReceiverId] =
    useState<string | null>(null)
  const autoConvergenceActiveRef = useRef(false)
  const convergenceMultiplierRef = useRef(1)
  const convergenceSegmentIndexRef = useRef(0)
  const forceRecomputeRef = useRef(false)
  const convergenceAggregateRef = useRef<RayTraceResult | null>(null)
  const handledConvergenceJobRef = useRef<string | null>(null)
  const launchedSegmentRef = useRef({ rayMultiplier: 1, segmentIndex: 0 })
  const [resumeState, setResumeState] = useState<{
    caseId:string; setupHash:string; jobId:string; rayMultiplier:number; segmentIndex:number;
    cumulativeMultiplier:number; aggregate:RayTraceResult|null;
    history:{rays:number;totalError:number;peakError:number;peakNit:number;flux:number}[];
  } | null>(null)
  const autoRetryJobIdRef = useRef<string | null>(null)
  const singleRunSetupRef = useRef<{
    caseId: string
    setupHash: string
  } | null>(null)
  const autoRetryAbortControllerRef = useRef<AbortController | null>(null)
  const autoConvergenceCancelTokenRef = useRef(autoConvergenceCancelToken)
  const handledAutoConvergenceCancelTokenRef = useRef(
    autoConvergenceCancelToken,
  )
  autoConvergenceCancelTokenRef.current = autoConvergenceCancelToken
  const [convergenceHistory, setConvergenceHistory] = useState<
    { rays: number; totalError: number; peakError: number; peakNit: number; flux: number }[]
  >([])
  const convergenceHistoryRef = useRef<
    { rays: number; totalError: number; peakError: number; peakNit: number; flux: number }[]
  >([])
  const [autoConvergenceStatus, setAutoConvergenceStatus] = useState('')
  const selectedFaceIds = useWorkspaceStore(
    workspaceSelectors.selectedFaceIds,
  )
  const selectedComponentIds = useWorkspaceStore(
    workspaceSelectors.selectedComponentIds,
  )
  const emitters = useWorkspaceStore(workspaceSelectors.emitters)
  const receivers = useWorkspaceStore(workspaceSelectors.receivers)
  const bsdfAssets = useWorkspaceStore(workspaceSelectors.bsdfAssets)
  const materialAssignments = useWorkspaceStore(
    workspaceSelectors.materialAssignments,
  )
  const transformRules = useWorkspaceStore(
    workspaceSelectors.transformRules,
  )
  const excludedComponentIds = useWorkspaceStore(
    workspaceSelectors.excludedComponentIds,
  )
  const deletedComponentIds = useWorkspaceStore(
    workspaceSelectors.deletedComponentIds,
  )
  const roiScopes = useWorkspaceStore(workspaceSelectors.roiScopes)
  const previewBlockers = useLeakPreviewStore((state) => state.blockers)
  const previewAllowedAreas = useLeakPreviewStore((state) => state.ignoreAreas)
  const config = useWorkspaceStore(workspaceSelectors.rayTraceConfig)
  const activeJobId = useWorkspaceStore(
    workspaceSelectors.activeRayTraceJobId,
  )
  const activeCadCaseId = useWorkspaceStore(
    workspaceSelectors.activeCadCaseId,
  )
  const singleRayTraceRun = useWorkspaceStore(
    workspaceSelectors.singleRayTraceRun,
  )
  const batchRayTraceActive = useWorkspaceStore(
    workspaceSelectors.batchRayTraceActive,
  )
  const activeCad = useWorkspaceStore(workspaceSelectors.activeCad)
  const cadCases = useWorkspaceStore(workspaceSelectors.cadCases)
  const actions = useWorkspaceStore(workspaceSelectors.actions)
  const queryClient = useQueryClient()
  const editingEmitter =
    emitters.find(
      (emitter) => emitter.emitter_id === editingEmitterId,
    ) ?? null
  const editingEmitterGroup = useMemo(
    () => editingEmitterGroupId
      ? emitters
          .filter((emitter) => emitter.array_group_id === editingEmitterGroupId)
          .sort((left, right) => (left.array_index ?? 0) - (right.array_index ?? 0))
      : [],
    [editingEmitterGroupId, emitters],
  )
  const emitterRows = useMemo(() => {
    const rows: { key: string; groupId: string | null; emitters: EmitterSpec[] }[] = []
    const grouped = new Map<string, EmitterSpec[]>()
    for (const emitter of emitters) {
      if (!emitter.array_group_id) {
        rows.push({ key: emitter.emitter_id, groupId: null, emitters: [emitter] })
        continue
      }
      const current = grouped.get(emitter.array_group_id)
      if (current) current.push(emitter)
      else {
        const members = [emitter]
        grouped.set(emitter.array_group_id, members)
        rows.push({ key: emitter.array_group_id, groupId: emitter.array_group_id, emitters: members })
      }
    }
    for (const row of rows) {
      row.emitters.sort((left, right) => (left.array_index ?? 0) - (right.array_index ?? 0))
    }
    return rows
  }, [emitters])
  const editingReceiver =
    receivers.find(
      (receiver) => receiver.receiver_id === editingReceiverId,
    ) ?? null
  const startMutation = useStartRayTraceMutation()
  const stopMutation = useStopRayTraceMutation()
  const gpuCudaStatusQuery = useGpuCudaStatusQuery(
    config.compute_backend === 'gpu_cuda',
  )
  const executionJobId = singleRayTraceRun?.jobId ?? activeJobId
  const jobQuery = useRayTraceJobQuery(executionJobId)
  const job = jobQuery.data
  const canResume = Boolean(job?.resume_available && resumeState && job.job_id === resumeState.jobId &&
    activeCadCaseId === resumeState.caseId && actions.validateCadCaseRayTraceSetup(resumeState.caseId,resumeState.setupHash) === 'current')
  const latestResult = job?.status === 'completed' && job.job_id === activeJobId
    ? job.result : null
  const isRunning =
    startMutation.isPending ||
    job?.status === 'queued' ||
    job?.status === 'running'
  const enabledEmitterCount = emitters.filter(
    (emitter) => emitter.enabled,
  ).length
  const runOptionEmitterRayCount = emitters[0]?.ray_count ?? config.ray_count
  const enabledEmitterRayCount = emitters
    .filter((emitter) => emitter.enabled)
    .reduce(
      (total, emitter) => total + Math.max(1, emitter.ray_count),
      0,
    )
  const hasMixedEmitterRayCounts =
    new Set(emitters.map((emitter) => emitter.ray_count)).size > 1
  const enabledReceiverCount = receivers.filter(
    (receiver) => receiver.enabled,
  ).length
  const gpuCudaProbeReady =
    gpuCudaStatusQuery.isSuccess &&
    !gpuCudaStatusQuery.isFetching &&
    !gpuCudaStatusQuery.isRefreshing &&
    !gpuCudaStatusQuery.isError &&
    !gpuCudaStatusQuery.refreshFailed &&
    isGpuCudaStatusReady(gpuCudaStatusQuery.data)
  const gpuCudaReady =
    config.compute_backend !== 'gpu_cuda' ||
    gpuCudaProbeReady
  const enabledPreviewBlockerCount = previewBlockers.filter(
    (blocker) => blocker.enabled,
  ).length
  const precisionPreviewConstraints = useMemo(
    () => buildPrecisionPreviewConstraints(
      previewBlockers,
      previewAllowedAreas,
      Boolean(config.apply_preview_blockers),
      Boolean(config.apply_allowed_areas),
    ),
    [
      config.apply_allowed_areas,
      config.apply_preview_blockers,
      previewAllowedAreas,
      previewBlockers,
    ],
  )
  const enabledViewReceivers = receivers.filter((receiver) => receiver.enabled && receiver.view_angles)
  let viewRunCount = 1
  let viewRunError: string | null = null
  try { if (enabledViewReceivers.length) viewRunCount = Math.max(...enabledViewReceivers.map((receiver) => receiverViewAnglePairs(receiver.view_angles!).length)) }
  catch (error) { viewRunError = error instanceof Error ? error.message : String(error) }
  if (viewRunCount > 1 && enabledReceiverCount !== 1) viewRunError = '각도별 해석에는 시야각 Receiver 하나만 활성화하세요.'
  if (viewRunCount > 1 && !onRunReceiverViewSweep) viewRunError = '각도별 해석은 메인 화면에서 실행하세요.'
  const canRun =
    viewRunError === null &&
    scene !== undefined &&
    enabledEmitterCount > 0 &&
    enabledReceiverCount > 0 &&
    gpuCudaReady &&
    !isRunning &&
    singleRayTraceRun === null &&
    !batchRayTraceActive &&
    !batchRayTracingRunning

  useEffect(() => {
    if (
      autoConvergenceCancelToken <=
      handledAutoConvergenceCancelTokenRef.current
    ) return
    handledAutoConvergenceCancelTokenRef.current = autoConvergenceCancelToken
    const autoRetryStartPending =
      autoRetryAbortControllerRef.current !== null
    const hadPendingAutoConvergence =
      autoConvergenceActiveRef.current ||
      autoRetryStartPending ||
      autoRetryJobIdRef.current !== null
    autoConvergenceActiveRef.current = false
    autoRetryAbortControllerRef.current?.abort()
    autoRetryAbortControllerRef.current = null
    const autoRetryJobId = autoRetryJobIdRef.current
    autoRetryJobIdRef.current = null
    if (autoRetryJobId) {
      stopMutation.mutate({ jobId: autoRetryJobId })
      if (activeJobId === autoRetryJobId) {
        // Keep the completed result that was already being reviewed, while
        // detaching the canceled automatic retry so its partial result cannot
        // reopen the report window after the user closes it.
        actions.setActiveRayTraceJobId(null)
      }
    } else if (hadPendingAutoConvergence && !autoRetryStartPending) {
      // The previous segment is already terminal and no retry owns the lock.
      actions.setSingleRayTraceRun(null)
    }
    if (hadPendingAutoConvergence) {
      singleRunSetupRef.current = null
      setAutoConvergenceStatus(
        '결과 창을 닫아 이후 Auto convergence 추가 실행을 취소했습니다.',
      )
    }
  }, [actions, activeJobId, autoConvergenceCancelToken, stopMutation])

  useEffect(
    () => () => actions.setEmitterFaceSelectionArmed(false),
    [actions],
  )

  useEffect(() => {
    if (!editRequest) return
    actions.setEmitterFaceSelectionArmed(false)
    actions.setSelectedFaceIds([])
    actions.setSelectedComponentIds([])
    if (
      editRequest.kind === 'emitter' &&
      emitters.some(
        (emitter) => emitter.emitter_id === editRequest.id,
      )
    ) {
      setReceiverMode(null)
      setEditingReceiverId(null)
      setEmitterMode(null)
      setEditingEmitterGroupId(null)
      setEditingEmitterId(editRequest.id)
    } else if (
      editRequest.kind === 'receiver' &&
      receivers.some(
        (receiver) => receiver.receiver_id === editRequest.id,
      )
    ) {
      setEmitterMode(null)
      setEditingEmitterId(null)
      setReceiverMode(null)
      setEditingReceiverId(editRequest.id)
    }
    onEditRequestHandled?.()
  }, [
    actions,
    editRequest,
    emitters,
    onEditRequestHandled,
    receivers,
  ])

  const updateConfig = (patch: Partial<RayTraceConfigRequest>) => {
    actions.setRayTraceConfig({ ...config, ...patch })
  }

  const launchRun = useCallback(async (
    rayMultiplier = 1,
    autoRetry = false,
    segmentIndex = 0,
    restart = false,
    expectedResume = false,
  ) => {
    const executionState = workspaceStore.getState()
    const currentSingleRun = executionState.singleRayTraceRun
    if (
      !scene ||
      !activeCadCaseId ||
      executionState.batchRayTraceActive ||
      (!autoRetry && currentSingleRun !== null) ||
      (autoRetry && currentSingleRun?.caseId !== activeCadCaseId) ||
      !emitters.some((emitter) => emitter.enabled) ||
      !receivers.some((receiver) => receiver.enabled)
    ) return false
    if (!autoRetry) {
      const [snapshot] = snapshotCadCasesForRayTrace(
        executionState,
        [activeCadCaseId],
      )
      if (!snapshot) return false
      singleRunSetupRef.current = {
        caseId: snapshot.caseId,
        setupHash: snapshot.setupHash,
      }
    } else {
      const setup = singleRunSetupRef.current
      const freshness = setup
        ? executionState.actions.validateCadCaseRayTraceSetup(
            setup.caseId,
            setup.setupHash,
          )
        : 'missing'
      if (
        !setup ||
        setup.caseId !== activeCadCaseId ||
        freshness !== 'current'
      ) {
        autoConvergenceActiveRef.current = false
        singleRunSetupRef.current = null
        if (currentSingleRun?.jobId) {
          actions.clearSingleRayTraceRun(currentSingleRun.jobId)
        } else {
          actions.setSingleRayTraceRun(null)
        }
        actions.setActiveRayTraceJobId(null)
        setAutoConvergenceStatus(
          '실행 중 Case 조건이 변경되어 추가 해석을 중단했습니다. 현재 조건으로 다시 실행해 주세요.',
        )
        return false
      }
    }
    actions.setSingleRayTraceRun({
      caseId: activeCadCaseId,
      jobId: null,
    })
    launchedSegmentRef.current = {rayMultiplier,segmentIndex}
    const requestForScene = (requestScene: ScenePayload) => {
      const request = buildRayTraceRequest({
        scene: requestScene,
        projectName: activeCad?.displayName || 'TV-Leakage-Direct',
        emitters: emitters.map((emitter) => ({
          ...emitter,
          ray_count: Math.max(1, Math.trunc(emitter.ray_count * rayMultiplier)),
        })),
        receivers,
        materialAssignments,
        bsdfAssets,
        transformRules,
        excludedComponentIds,
        deletedComponentIds,
        roiScopes,
        config,
        auxiliaryBlockers: precisionPreviewConstraints,
      })
      if (config.auto_convergence) {
        request.config.seed = convergenceSegmentSeed(config.seed, segmentIndex)
        request.emitters = request.emitters.map((emitter) => ({
          ...emitter,
          seed: emitter.seed === null
            ? null
            : convergenceSegmentSeed(emitter.seed, segmentIndex),
        }))
      }
      if (restart) request.restart_from_beginning = true
      request.resume_scope = activeCadCaseId
      return request
    }
    const cancelTokenAtStart = autoConvergenceCancelTokenRef.current
    const abortController = autoRetry ? new AbortController() : null
    if (autoRetry) {
      autoRetryAbortControllerRef.current?.abort()
      autoRetryAbortControllerRef.current = abortController
    }
    try {
      // Once the request has been dispatched, aborting the HTTP response can
      // lose the server-created job id and leave an orphan worker behind. Keep
      // the start request alive, then use the returned id to stop it explicitly
      // when the result window was closed while the response was in flight.
      const start = (requestScene: ScenePayload) => startMutation.mutateAsync({
        request: requestForScene(requestScene),
      })
      let startedJob: RayTraceJob
      try {
        startedJob = await start(scene)
      } catch (error) {
        const cacheExpired = error instanceof Error &&
          error.message.includes('CAD scene cache expired')
        if (!cacheExpired || !activeCad?.path || abortController?.signal.aborted) throw error
        setAutoConvergenceStatus('CAD Scene 캐시를 자동 복구하고 있습니다.')
        const accessoryPaths = scene.metadata.source_files?.slice(1) ?? []
        const refreshed = await apiClient.refreshScene(activeCad.path, {
          signal: abortController?.signal,
        }, accessoryPaths, scene.metadata.viewer_binding ?? '')
        const refreshedScene: ScenePayload = {
          ...scene,
          metadata: {
            ...scene.metadata,
            scene_token: refreshed.scene_token,
          },
        }
        queryClient.setQueryData(
          apiQueryKeys.scene(activeCad.path, accessoryPaths),
          refreshedScene,
        )
        leakPreviewStore.getState().rebindSceneToken(refreshed.scene_token)
        startedJob = await start(refreshedScene)
        setAutoConvergenceStatus('CAD Scene 캐시 복구 완료 · Ray Tracing을 시작했습니다.')
      }
      actions.setSingleRayTraceRun({
        caseId: activeCadCaseId,
        jobId: startedJob.job_id,
      })
      if (startedJob.resumed_from_job_id) setAutoConvergenceStatus(`중단 지점 ${startedJob.processed_rays.toLocaleString()} Ray부터 이어 실행합니다.`)
      else if (expectedResume) setAutoConvergenceStatus('보관 상태가 해제되었거나 입력이 달라 처음부터 실행합니다.')
      if (autoRetryAbortControllerRef.current === abortController) {
        autoRetryAbortControllerRef.current = null
      }
      if (
        autoRetry &&
        (cancelTokenAtStart !== autoConvergenceCancelTokenRef.current ||
          !autoConvergenceActiveRef.current)
      ) {
        stopMutation.mutate({ jobId: startedJob.job_id })
        return false
      }
      autoRetryJobIdRef.current = autoRetry ? startedJob.job_id : null
      actions.setActiveRayTraceJobId(startedJob.job_id)
      return true
    } catch (error) {
      if (autoRetryAbortControllerRef.current === abortController) {
        autoRetryAbortControllerRef.current = null
      }
      if (autoRetry && abortController?.signal.aborted) {
        actions.setSingleRayTraceRun(null)
        singleRunSetupRef.current = null
        return false
      }
      autoConvergenceActiveRef.current = false
      actions.setSingleRayTraceRun(null)
      singleRunSetupRef.current = null
      setAutoConvergenceStatus(
        `Ray Tracing 실행을 시작하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
      )
      return false
    }
  }, [activeCad?.displayName, activeCad?.path, activeCadCaseId, config, deletedComponentIds, emitters, excludedComponentIds, materialAssignments, bsdfAssets, precisionPreviewConstraints, queryClient, receivers, roiScopes, scene, startMutation, stopMutation, transformRules, actions])

  const handleRun = async (restart = false) => {
    if (
      batchRayTracingRunning ||
      workspaceStore.getState().batchRayTraceActive ||
      workspaceStore.getState().singleRayTraceRun !== null
    ) return
    if (viewRunError) { setAutoConvergenceStatus(viewRunError); return }
    if (viewRunCount > 1 && enabledViewReceivers[0]) { onRunReceiverViewSweep?.(enabledViewReceivers[0].receiver_id); return }
    autoConvergenceActiveRef.current = config.auto_convergence ?? false
    autoRetryJobIdRef.current = null
    autoRetryAbortControllerRef.current?.abort()
    autoRetryAbortControllerRef.current = null
    const continuation = !restart && canResume ? resumeState : null
    convergenceMultiplierRef.current = continuation?.cumulativeMultiplier ?? 1
    convergenceSegmentIndexRef.current = continuation?.segmentIndex ?? 0
    forceRecomputeRef.current = restart
    convergenceAggregateRef.current = continuation?.aggregate ?? null
    // The previous partial result must not be processed again while start is pending.
    handledConvergenceJobRef.current = job?.job_id ?? null
    setAutoConvergenceStatus(
      continuation ? '중단 지점에서 이어 실행합니다.' : config.auto_convergence ? '자동 수렴 1차 해석을 시작합니다.' : '',
    )
    setConvergenceHistory(continuation?.history ?? [])
    convergenceHistoryRef.current = continuation?.history ?? []
    await launchRun(continuation?.rayMultiplier ?? 1, false, continuation?.segmentIndex ?? 0, restart, Boolean(continuation))
  }

  useEffect(() => {
    if (!job || job.status !== 'completed' || !job.result) return
    if (handledConvergenceJobRef.current === job.job_id) return
    handledConvergenceJobRef.current = job.job_id
    const runSetup = singleRunSetupRef.current
    const freshness = runSetup
      ? actions.validateCadCaseRayTraceSetup(
          runSetup.caseId,
          runSetup.setupHash,
        )
      : 'missing'
    if (freshness !== 'current') {
      autoConvergenceActiveRef.current = false
      singleRunSetupRef.current = null
      actions.clearSingleRayTraceRun(job.job_id)
      actions.setActiveRayTraceJobId(null)
      setAutoConvergenceStatus(
        freshness === 'missing'
          ? '실행 대상 Case를 찾을 수 없어 결과를 저장하지 않았습니다.'
          : '실행 중 Case 조건이 변경되어 이전 조건의 결과를 저장하지 않았습니다. 현재 조건으로 다시 실행해 주세요.',
      )
      return
    }
    if (autoRetryJobIdRef.current === job.job_id) {
      autoRetryJobIdRef.current = null
    }
    let accumulatedResult = job.result
    if (job.phase === 'stopped' || job.stopped_early) autoConvergenceActiveRef.current = false
    if (job.resume_available && runSetup) {
      setResumeState({...runSetup,jobId:job.job_id,...launchedSegmentRef.current,
        cumulativeMultiplier:convergenceMultiplierRef.current,
        aggregate:convergenceAggregateRef.current,history:convergenceHistoryRef.current})
    }
    if (config.auto_convergence) {
      try {
        const performance = job.result.metrics._performance_summary
        const incompleteReceiverPasses =
          (job.phase === 'stopped' || job.stopped_early) &&
          performance && typeof performance === 'object' &&
          'receiver_pass_count' in performance &&
          Number(performance.receiver_pass_count) > 1
        accumulatedResult = incompleteReceiverPasses
          ? convergenceAggregateRef.current ?? job.result
          : mergeConvergenceRayTraceResults(convergenceAggregateRef.current, job.result)
      } catch {
        autoConvergenceActiveRef.current = false
        singleRunSetupRef.current = null
        actions.clearSingleRayTraceRun(job.job_id)
        setAutoConvergenceStatus(
          'Receiver 또는 해석 설정이 실행 중 변경되어 누적을 중단했습니다.',
        )
        return
      }
      convergenceAggregateRef.current = accumulatedResult
    }
    const enabledIds = receivers.filter((receiver) => receiver.enabled).map((receiver) => receiver.receiver_id)
    const receiverMetrics = enabledIds.map((id) => {
      const value = accumulatedResult.metrics[id]
      return value && typeof value === 'object' ? value as Record<string, unknown> : {}
    })
    const totalError = Math.max(...receiverMetrics.map((value) => metricErrorPercent(value.error_estimate_percent)))
    const peakError = Math.max(...receiverMetrics.map((value) => metricErrorPercent(value.peak_error_estimate_percent)))
    const peakNit = Math.max(...receiverMetrics.map((value) => Number(value.peak_nit_est) || 0), 0)
    const flux = receiverMetrics.reduce((sum, value) => sum + (Number(value.total_flux_lumen) || 0), 0)
    const historyEntry = {
      rays: accumulatedResult.total_rays,
      totalError,
      peakError,
      peakNit,
      flux,
    }
    const nextHistory = [...convergenceHistoryRef.current, historyEntry]
    convergenceHistoryRef.current = nextHistory
    setConvergenceHistory(nextHistory)
    accumulatedResult.metrics._convergence_history = nextHistory
    actions.setActiveCadCaseResult(accumulatedResult)
    const convergenceTarget = config.convergence_target_percent ?? 5
    const converged = receiverMetrics.length > 0 && receiverMetrics.every(
      (metric) => receiverMeetsStatisticalTarget(metric, convergenceTarget, true),
    )
    if (!autoConvergenceActiveRef.current || converged) {
      autoConvergenceActiveRef.current = false
      singleRunSetupRef.current = null
      actions.clearSingleRayTraceRun(job.job_id)
      if (config.auto_convergence) {
        setAutoConvergenceStatus(
          converged
            ? `통계 목표 ${convergenceTarget}% 및 연속 2회 Peak 안정성 기준을 충족했습니다.`
            : '자동 수렴이 비활성화되어 현재 결과에서 종료했습니다.',
        )
      }
      return
    }
    const currentMultiplier = convergenceMultiplierRef.current
    const nextMultiplier = currentMultiplier * 2
    if (nextMultiplier > (config.max_convergence_multiplier ?? 8)) {
      autoConvergenceActiveRef.current = false
      singleRunSetupRef.current = null
      actions.clearSingleRayTraceRun(job.job_id)
      setAutoConvergenceStatus(
        `최대 Ray 배수 ${(config.max_convergence_multiplier ?? 8)}배에 도달하여 종료했습니다.`,
      )
      return
    }
    const incrementalMultiplier = nextMultiplier - currentMultiplier
    convergenceMultiplierRef.current = nextMultiplier
    convergenceSegmentIndexRef.current += 1
    const incrementalRays = enabledEmitterRayCount * incrementalMultiplier
    const nextTotalRays = enabledEmitterRayCount * nextMultiplier
    setAutoConvergenceStatus(
      `통계 오차·Peak 안정성을 확인하기 위해 ${incrementalRays.toLocaleString()} Ray를 추가합니다. 누적 ${nextTotalRays.toLocaleString()} Ray`,
    )
    void launchRun(
      incrementalMultiplier,
      true,
      convergenceSegmentIndexRef.current,
      forceRecomputeRef.current,
    )
  }, [actions, config.auto_convergence, config.convergence_target_percent, config.max_convergence_multiplier, enabledEmitterRayCount, job, launchRun, receivers])

  const progress =
    job?.status === 'completed' && job.phase !== 'stopped'
      ? 1
      : Math.max(0, Math.min(1, job?.progress ?? 0))
  const errorMessage =
    job?.status === 'failed'
      ? job.error
      : startMutation.error?.message ?? jobQuery.error?.message

  return (
    <div className="space-y-4">
      <ComputeDeviceSelector
        value={config.compute_backend}
        disabled={isRunning}
        status={gpuCudaStatusQuery.data}
        pending={
          gpuCudaStatusQuery.isPending ||
          gpuCudaStatusQuery.isFetching ||
          gpuCudaStatusQuery.isRefreshing
        }
        failed={
          gpuCudaStatusQuery.isError || gpuCudaStatusQuery.refreshFailed
        }
        onChange={(computeBackend) =>
          updateConfig({
            compute_backend: computeBackend,
            ...(computeBackend === 'gpu_cuda' &&
            config.intersection_backend === 'brute_force'
              ? { intersection_backend: 'bvh' as const }
              : {}),
          })
        }
        onRetry={() => void gpuCudaStatusQuery.refresh()}
      />

      <CollapsibleSection
        title={`ROI · 활성 ${roiScopes.filter(scope => scope.active).length}개`}
        defaultOpen={roiScopes.some(scope => scope.active)}
        onOpenChange={open => { if (!open) actions.setRoiBoxSelectionArmed(false) }}
      >
        <RoiSelectionPanel scene={scene} />
      </CollapsibleSection>

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground uppercase">
            <Lightbulb className="size-3.5 text-warning" />
            Emitter
            <HelpTooltip label="Emitter 도움말">
              빛이 나오는 발광면입니다. CAD surface는 기존 모델의 face를
              그대로 발광면으로 쓰고, Datum plane은 좌표를 직접 입력해
              CAD와 무관한 평면을 새로 배치합니다. 여러 개를 등록하고
              체크박스로 해석 적용을 켜고 끌 수 있습니다. 눈 아이콘은 면·방향·분포 표시만 바꾸며 숨겨도 해석에는 사용됩니다. ROI 미리보기에서는 표시도 ROI 경계로 잘립니다.
            </HelpTooltip>
          </div>
          <div className="flex items-center gap-1"><Button size="sm" variant="outline" disabled={emitters.length === 0} onClick={() => {
            const visible = emitters.every((emitter) => emitter.visible === false)
            emitters.forEach((emitter) => actions.setEmitterVisible(emitter.emitter_id, visible))
          }}>{emitters.every((emitter) => emitter.visible === false) ? <EyeOff /> : <Eye />}{emitters.every((emitter) => emitter.visible === false) ? 'Show All' : 'Hide All'}</Button><Badge variant="outline">{emitters.length}</Badge></div>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          <Button
            variant="outline"
            size="sm"
            aria-label="Add CAD Surface Emitter"
            disabled={!scene || isRunning}
            onClick={() => {
              setEditingEmitterId(null)
              setEditingEmitterGroupId(null)
              actions.setSelectedFaceIds([])
              actions.setSelectedComponentIds([])
              actions.setEmitterSelectionTarget('surface')
              actions.setEmitterFaceSelectionArmed(true)
              setEmitterMode('face')
            }}
          >
            <Plus />
            CAD Surface
          </Button>
          <Button
            variant="outline"
            size="sm"
            aria-label="Add CAD Body Emitter"
            disabled={!scene || isRunning}
            onClick={() => {
              setEditingEmitterId(null)
              setEditingEmitterGroupId(null)
              actions.setSelectedFaceIds([])
              actions.setSelectedComponentIds([])
              actions.setEmitterSelectionTarget('body')
              actions.setEmitterFaceSelectionArmed(true)
              setEmitterMode('body')
            }}
          >
            <Plus />
            CAD Body
          </Button>
          <Button
            variant="outline"
            size="sm"
            aria-label="Add Datum Plane Emitter"
            disabled={!scene || isRunning}
            onClick={() => {
              setEditingEmitterId(null)
              setEditingEmitterGroupId(null)
              actions.setEmitterFaceSelectionArmed(false)
              actions.setEmitterSelectionTarget('surface')
              setEmitterMode('datum_plane')
            }}
          >
            <Plus />
            Datum Plane
          </Button>
        </div>
        {emitters.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
            등록된 광원이 없습니다.
          </p>
        ) : (
          <CollapsibleSection title="광원 목록" count={emitters.length} defaultOpen={emitters.length <= 6}><div className="space-y-1.5">
            {emitterRows.map((row) => {
              if (!row.groupId || row.emitters.length === 1) {
                const emitter = row.emitters[0]
                return (
                  <div key={row.key} className="flex items-center gap-2 rounded-lg border border-border bg-background/40 p-2">
                    <input
                      aria-label={`Enable ${rayObjectDisplayName('emitter', emitter.emitter_id)}`}
                      type="checkbox"
                      checked={emitter.enabled}
                      disabled={isRunning}
                      onChange={(event) => actions.setEmitterEnabled(emitter.emitter_id, event.currentTarget.checked)}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-semibold">{rayObjectDisplayName('emitter', emitter.emitter_id)}</div>
                      <div className="text-xs text-muted-foreground">
                        {emitter.emitter_type === 'face'
                          ? emitter.source_component_ids?.length
                            ? `CAD Body · ${emitter.source_component_ids.length}`
                            : 'CAD Surface'
                          : `${emitter.width_mm} × ${emitter.height_mm} mm`}
                        {' · '}{emitter.ray_count.toLocaleString()} Rays
                      </div>
                    </div>
                    <Button variant="ghost" size="icon-xs" aria-label={`${emitter.visible !== false ? 'Hide' : 'Show'} ${rayObjectDisplayName('emitter', emitter.emitter_id)}`} onClick={() => actions.setEmitterVisible(emitter.emitter_id, emitter.visible === false)}>{emitter.visible !== false ? <Eye /> : <EyeOff />}</Button>
                    <Button variant="ghost" size="icon-xs" aria-label={`Edit ${rayObjectDisplayName('emitter', emitter.emitter_id)}`} disabled={isRunning}
                      onClick={() => {
                        actions.setEmitterFaceSelectionArmed(false)
                        actions.setSelectedFaceIds([])
                        actions.setSelectedComponentIds([])
                        setEmitterMode(null)
                        setEditingEmitterGroupId(null)
                        setEditingEmitterId(emitter.emitter_id)
                      }}><Pencil /></Button>
                    <Button variant="ghost" size="icon-xs" aria-label={`Delete ${rayObjectDisplayName('emitter', emitter.emitter_id)}`} disabled={isRunning}
                      onClick={() => actions.removeEmitter(emitter.emitter_id)}><Trash2 /></Button>
                  </div>
                )
              }
              const groupNumber = row.groupId.replace(/^led_array_0*/, '') || row.groupId
              const allEnabled = row.emitters.every((emitter) => emitter.enabled)
              const totalRays = row.emitters.reduce((sum, emitter) => sum + emitter.ray_count, 0)
              return (
                <details key={row.key} className="rounded-lg border border-primary/25 bg-primary/5">
                  <summary className="flex cursor-pointer list-none items-center gap-2 p-2">
                    <input
                      aria-label={`Enable LED Array ${groupNumber}`}
                      type="checkbox"
                      checked={allEnabled}
                      disabled={isRunning}
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) => row.emitters.forEach((emitter) => actions.setEmitterEnabled(emitter.emitter_id, event.currentTarget.checked))}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-semibold">LED Array {groupNumber}</div>
                      <div className="text-xs text-muted-foreground">{row.emitters.length} LEDs · {totalRays.toLocaleString()} Rays</div>
                    </div>
                    <Button variant="ghost" size="icon-xs" aria-label={`${row.emitters.some((emitter) => emitter.visible !== false) ? 'Hide' : 'Show'} LED Array ${groupNumber}`} onClick={(event) => { event.preventDefault(); const visible = row.emitters.every((emitter) => emitter.visible === false); row.emitters.forEach((emitter) => actions.setEmitterVisible(emitter.emitter_id, visible)) }}>{row.emitters.some((emitter) => emitter.visible !== false) ? <Eye /> : <EyeOff />}</Button>
                    <Button variant="ghost" size="icon-xs" aria-label={`Edit LED Array ${groupNumber}`} disabled={isRunning}
                      onClick={(event) => {
                        event.preventDefault()
                        actions.setEmitterFaceSelectionArmed(false)
                        actions.setSelectedFaceIds([])
                        actions.setSelectedComponentIds([])
                        setEmitterMode(null)
                        setEditingEmitterGroupId(row.groupId)
                        setEditingEmitterId(row.emitters[0].emitter_id)
                      }}><Pencil /></Button>
                    <Button variant="ghost" size="icon-xs" aria-label={`Delete LED Array ${groupNumber}`} disabled={isRunning}
                      onClick={(event) => {
                        event.preventDefault()
                        row.emitters.forEach((emitter) => actions.removeEmitter(emitter.emitter_id))
                      }}><Trash2 /></Button>
                  </summary>
                  <div className="space-y-1 border-t border-primary/15 p-2">
                    {row.emitters.map((emitter, index) => (
                      <div key={emitter.emitter_id} className="flex items-center gap-2 rounded-md bg-background/60 px-2 py-1.5">
                        <span className="min-w-0 flex-1 truncate text-xs font-medium">LED {index + 1} · {rayObjectDisplayName('emitter', emitter.emitter_id)}</span>
                        <Button variant="ghost" size="icon-xs" aria-label={`${emitter.visible !== false ? 'Hide' : 'Show'} LED ${index + 1} in Array ${groupNumber}`} onClick={() => actions.setEmitterVisible(emitter.emitter_id, emitter.visible === false)}>{emitter.visible !== false ? <Eye /> : <EyeOff />}</Button>
                        <Button variant="ghost" size="icon-xs" aria-label={`Edit LED ${index + 1} in Array ${groupNumber}`} disabled={isRunning}
                          onClick={() => {
                            setEditingEmitterGroupId(null)
                            setEditingEmitterId(emitter.emitter_id)
                          }}><Pencil /></Button>
                        <Button variant="ghost" size="icon-xs" aria-label={`Delete LED ${index + 1} in Array ${groupNumber}`} disabled={isRunning}
                          onClick={() => actions.removeEmitter(emitter.emitter_id)}><Trash2 /></Button>
                      </div>
                    ))}
                  </div>
                </details>
              )
            })}
          </div></CollapsibleSection>
        )}
      </section>

      <section className="space-y-2 border-t border-border pt-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground uppercase">
            <Aperture className="size-3.5 text-primary" />
            Receiver
            <HelpTooltip label="Receiver 도움말">
              빛을 받아 hit을 집계하는 수광면입니다. Datum plane은 좌표를
              직접 입력해 배치하고, Current view는 지금 3D Viewer 카메라가
              보고 있는 화면을 그대로 Receiver로 등록합니다. Acceptance
              각도 안으로 들어오는 ray만 hit으로 집계됩니다. 수광면의 위치·방향·크기가
              같으면 한 번 추적하고 수용각과 해상도별로 집계합니다. 다른 수광면과
              Receiver Diagnostics는 각각 추적합니다.
            </HelpTooltip>
          </div>
          <Badge variant="outline">{receivers.length}</Badge>
        </div>
        <div className="@container grid grid-cols-[repeat(3,minmax(0,1fr))] gap-1.5">
          <Button
            variant="outline"
            size="sm" className="h-auto min-h-7 min-w-0 whitespace-normal px-1 py-0.5 leading-tight"
            aria-label="Add Datum Plane Receiver"
            disabled={!scene || isRunning}
            onClick={() => {
              setEditingReceiverId(null)
              setReceiverMode('datum_plane')
            }}
          >
            <Plus className="hidden @min-[20rem]:block" />
            Datum Plane
          </Button>
          <Button
            variant="outline"
            size="sm" className="h-auto min-h-7 min-w-0 whitespace-normal px-1 py-0.5 leading-tight"
            aria-label="Add Current View Receiver"
            disabled={!scene || !cameraFrame || isRunning}
            onClick={() => {
              setEditingReceiverId(null)
              setReceiverMode('current_view')
            }}
          >
            <Camera className="hidden @min-[20rem]:block" />
            Current View
          </Button>
          <Button variant="outline" size="sm" className="h-auto min-h-7 min-w-0 whitespace-normal px-1 py-0.5 leading-tight" aria-label="Add View Angle Receiver" disabled={!scene || isRunning || batchRayTraceActive} onClick={() => { setEditingReceiverId(null); setReceiverMode('view_angle') }}><Aperture className="hidden @min-[20rem]:block" />시야각</Button>
        </div>
        {receivers.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
            등록된 수광부가 없습니다.
          </p>
        ) : (
          <CollapsibleSection title="수광부 목록" count={receivers.length} defaultOpen={receivers.length <= 6}><div className="space-y-1.5">
            {receivers.map((receiver) => (
              <div
                key={receiver.receiver_id}
                className="flex items-center gap-2 rounded-lg border border-border bg-background/40 p-2"
              >
                <input
                  aria-label={`Enable ${rayObjectDisplayName(
                    'receiver',
                    receiver.receiver_id,
                    receiver.display_name,
                  )}`}
                  type="checkbox"
                  checked={receiver.enabled}
                  disabled={isRunning}
                  onChange={(event) =>
                    actions.setReceiverEnabled(
                      receiver.receiver_id,
                      event.currentTarget.checked,
                    )
                  }
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold">
                    {rayObjectDisplayName(
                      'receiver',
                      receiver.receiver_id,
                      receiver.display_name,
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {receiver.view_angles ? `시야각 ${receiver.view_angles.horizontal_deg.toFixed(1)}° / ${receiver.view_angles.vertical_deg.toFixed(1)}°` : receiver.placement_mode === 'current_view'
                      ? 'Current View'
                      : 'Datum Plane'}
                    {' · '}
                    {receiver.width_mm.toFixed(1)} × {receiver.height_mm.toFixed(1)} mm
                    {receiver.path_guidance_percent != null && ` · 경로 유도 ${receiver.path_guidance_percent}%`}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Edit ${rayObjectDisplayName(
                    'receiver',
                    receiver.receiver_id,
                    receiver.display_name,
                  )}`}
                  disabled={isRunning}
                  onClick={() => {
                    setReceiverMode(null)
                    setEditingReceiverId(receiver.receiver_id)
                  }}
                >
                  <Pencil />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Delete ${rayObjectDisplayName(
                    'receiver',
                    receiver.receiver_id,
                    receiver.display_name,
                  )}`}
                  disabled={isRunning}
                  onClick={() =>
                    actions.removeReceiver(receiver.receiver_id)
                  }
                >
                  <Trash2 />
                </Button>
              </div>
            ))}
          </div></CollapsibleSection>
        )}
      </section>

      <section className="border-t border-border pt-3">
        <details className="group rounded-lg border border-border bg-background/35">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-3 py-2.5 text-sm font-semibold text-foreground uppercase transition-colors hover:bg-primary/5 [&::-webkit-details-marker]:hidden">
            <Activity className="size-3.5" />
            <span className="flex-1">Run Options</span>
            <span className="hidden text-xs font-medium normal-case tracking-normal text-muted-foreground group-open:inline">
              접기
            </span>
            <HelpTooltip label="Run Options 도움말">
              Ray 수, 최대 반사 횟수, Blocker 적용을 먼저 확인하세요.
            </HelpTooltip>
          </summary>
          <div className="grid gap-4 border-t border-border p-3">
            <RunOptionCheckbox
              label="Blocker"
              checked={Boolean(config.apply_preview_blockers)}
              disabled={isRunning}
              onChange={(checked) => updateConfig({ apply_preview_blockers: checked })}
              status={`${config.apply_preview_blockers ? 'ON' : 'OFF'} · ${enabledPreviewBlockerCount}개`}
              help="Preview에서 활성화한 사각 블록과 홀 마개를 정밀해석에서 기본 반사 재질을 가진 불투명 대체 형상으로 적용합니다."
            />
            <div className="grid gap-1">
              <NumberField
                label="Ray 수"
                ariaLabel="Run option emitter rays"
                value={runOptionEmitterRayCount}
                groupThousands
                min={1}
                step={1000}
                disabled={isRunning || emitters.length === 0}
                onChange={(value) =>
                  actions.setEmitterRayCount(value)
                }
                description={
                  hasMixedEmitterRayCounts
                    ? 'Emitter별 Ray 수가 서로 다릅니다. 값을 변경하면 모든 Emitter에 동일하게 적용됩니다.'
                    : 'Emitter 하나당 발사할 Ray 수입니다. 모든 등록 Emitter에 동일하게 적용됩니다.'
                }
              />
              <p className="text-xs text-muted-foreground">
                활성 Emitter 합계 {enabledEmitterRayCount.toLocaleString()} rays
                {hasMixedEmitterRayCounts ? ' · 광원별 설정값 다름' : null}
              </p>
            </div>
            <div className="grid gap-1">
              <NumberField
                label="Max reflections"
                value={config.max_depth}
                min={0}
                max={maxReflectionDepth}
                step={1}
                disabled={isRunning}
                onChange={(value) =>
                  updateConfig({ max_depth: Math.trunc(value) })
                }
                description="광선 1개당 최대 반사 횟수입니다 (0 = 직접광만, 최대 1,000회). Receiver 도달·탈출·에너지 종료 조건을 만나면 그 전에 끝납니다. 20 → 50 → 100 → 300 → 1,000 순서로 광량 변화를 비교하세요. 상한을 높인다고 실측 정확도가 자동으로 보장되지는 않습니다."
              />
              {config.max_depth > 100 ? (
                <p role="status" className="rounded-lg border border-border bg-muted/30 p-2.5 text-xs text-muted-foreground">
                  반사 상한이 100회를 초과했습니다. 실제 반사가 많으면 계산 시간이 길어질 수 있습니다.
                </p>
              ) : null}
            </div>
            <div className="grid gap-1">
              <NumberField
                label="Max stored"
                value={config.max_stored_paths}
                min={0}
                max={50000}
                step={100}
                disabled={isRunning}
                onChange={(value) =>
                  updateConfig({ max_stored_paths: Math.trunc(value) })
                }
                description="3D Viewer·Ray Contribution에 사용할 진단용 경로 수입니다. Receiver 도달 경로가 우선 저장되며, 값을 늘리면 희소한 영역의 반사 경로를 더 많이 볼 수 있지만 메모리·보고서 용량이 늘어납니다. 광학 통계 결과에는 영향을 주지 않습니다. 일반 분석은 5,000~10,000, 상세 진단은 20,000부터 권장합니다."
              />
              {config.store_ray_paths && config.max_stored_paths > 10_000 ? (
                <p role="status" className="rounded-md border border-amber-400/40 bg-amber-50/70 px-2 py-1.5 text-xs leading-4 text-amber-900 dark:bg-amber-950/25 dark:text-amber-200">
                  10,000개를 초과하면 100% 이후 결과 정리·전송, 메모리 사용량과 프로젝트 파일 크기가 크게 증가할 수 있습니다.
                </p>
              ) : null}
            </div>
            <details className="rounded-lg border border-border bg-muted/20">
              <summary className="cursor-pointer rounded-lg px-2.5 py-2 text-xs font-semibold text-muted-foreground hover:bg-muted/45">
                고급 옵션
              </summary>
              <div className="grid gap-4 border-t border-border p-2.5">
                <label className={fieldLabelClassName}>
                  <span className="flex items-center gap-1.5">
                    Energy threshold basis
                    <HelpTooltip label="Energy threshold basis 도움말">
                      초기 Ray 대비 비율을 사용하면 Ray 수를 바꿔도 광원별 초기 Ray 에너지를 기준으로 종료합니다.
                      절대 광속은 저장된 lm/Ray 기준을 사용합니다.
                    </HelpTooltip>
                  </span>
                  <select
                    className={inputClassName}
                    aria-label="Energy threshold basis"
                    disabled={isRunning}
                    value={config.min_energy_basis ?? 'absolute_lumen'}
                    onChange={(event) => updateConfig({ min_energy_basis:
                      event.currentTarget.value === 'initial_ray_fraction'
                        ? 'initial_ray_fraction' : 'absolute_lumen' })}
                  >
                    <option value="initial_ray_fraction">초기 Ray 대비 비율 (권장)</option>
                    <option value="absolute_lumen">절대 광속 (lm/Ray)</option>
                  </select>
                </label>
                <NumberField
                  className="grid content-start"
                  label={config.min_energy_basis === 'initial_ray_fraction' ? 'Minimum energy (ratio)' : 'Minimum energy (lm/Ray)'}
                  value={config.min_energy}
                  min={0}
                  max={config.min_energy_basis === 'initial_ray_fraction' ? 1 : undefined}
                  disabled={isRunning}
                  onChange={(value) => updateConfig({ min_energy: value })}
                  description={config.min_energy_basis === 'initial_ray_fraction'
                    ? '광원별 초기 Ray 에너지 대비 비율입니다. Russian roulette은 이 값 미만에서 확률 종료를 적용합니다. 0이면 에너지 종료가 해제되고 최대 반사 횟수는 유지됩니다.'
                    : 'Ray당 절대 광속입니다. Russian roulette은 이 값 미만에서 확률 종료를 적용합니다. 0이면 에너지 종료가 해제됩니다.'}
                />
                <label className={fieldLabelClassName}>
                  <span className="flex items-center gap-1.5">
                    Termination
                    <HelpTooltip label="Termination 도움말">
                      Energy threshold: Minimum energy 미만이면 즉시 종료합니다.
                      Russian roulette: 즉시 끊는 대신 확률적으로 생존시키고
                      생존한 ray는 에너지를 보정해, 통계적 편향 없이 계산량을
                      줄입니다.
                    </HelpTooltip>
                  </span>
                  <select
                    className={inputClassName}
                    aria-label="Ray termination mode"
                    value={config.termination_mode}
                    disabled={isRunning}
                    onChange={(event) =>
                      updateConfig({
                        termination_mode:
                          event.currentTarget.value === 'russian_roulette'
                            ? 'russian_roulette'
                            : 'threshold',
                      })
                    }
                  >
                    <option value="threshold">Energy threshold</option>
                    <option value="russian_roulette">Russian roulette</option>
                  </select>
                </label>
                <label className={fieldLabelClassName}>
                  <span className="flex items-center gap-1.5">
                    Contribution
                    <HelpTooltip label="Contribution 도움말">
                      Fast summary: 집계 통계만 빠르게 계산합니다. Detailed: face별
                      기여도까지 추적해 상세 분석이 가능하지만 더 오래 걸립니다.
                    </HelpTooltip>
                  </span>
                  <select
                    className={inputClassName}
                    aria-label="Contribution mode"
                    value={config.contribution_mode}
                    disabled={isRunning}
                    onChange={(event) =>
                      updateConfig({
                        contribution_mode:
                          event.currentTarget.value === 'detailed'
                            ? 'detailed'
                            : 'summary',
                      })
                    }
                  >
                    <option value="summary">Fast summary</option>
                    <option value="detailed">Detailed</option>
                  </select>
                </label>
                <div className="grid gap-3">
                  <RunOptionCheckbox
                    label="Auto convergence"
                    checked={config.auto_convergence ?? false}
                    disabled={isRunning}
                    onChange={(checked) => updateConfig({ auto_convergence: checked })}
                    help="Flux·Peak-area·Peak 셀의 표준오차와 연속 2회 누적 Peak 변화율이 목표 이하가 될 때까지 독립 Ray 구간을 추가해 누적 표본을 2배씩 늘립니다. 광량과 제곱합은 표본 수로 가중 결합합니다. 1→2→4→8배 설정은 총 8배 Ray를 처리합니다. 안정성 확인에는 최소 3회 결과가 필요하며, LT 정합이나 반사 상한 수렴을 보장하지 않습니다."
                  />
                  {config.auto_convergence ? (
                    <div className="grid grid-cols-2 gap-3">
                      <NumberField
                        className="grid content-start"
                        label="Target error (%)"
                        value={config.convergence_target_percent ?? 5}
                        min={0.1}
                        max={100}
                        step={0.5}
                        disabled={isRunning}
                        onChange={(value) => updateConfig({ convergence_target_percent: value })}
                        description="Flux·Peak-area·Peak 셀의 1σ 표준오차와 연속 2회 누적 Peak 변화율의 목표입니다. Peak 유효 표본도 30개 이상이어야 합니다. 값이 낮을수록 더 많은 Ray가 필요하며, LT 대비 오차를 뜻하지 않습니다."
                      />
                      <NumberField
                        className="grid content-start"
                        label="Max ray multiplier"
                        value={config.max_convergence_multiplier ?? 8}
                        min={1}
                        max={64}
                        step={1}
                        disabled={isRunning}
                        onChange={(value) => updateConfig({ max_convergence_multiplier: Math.trunc(value) })}
                        description="최초 Ray 수 대비 누적 표본 상한입니다. 10,000 Ray에 8배이면 독립 구간 10,000 + 10,000 + 20,000 + 40,000개로 총 80,000 Ray를 처리합니다. 상한 도달은 수렴 성공을 뜻하지 않습니다."
                      />
                    </div>
                  ) : null}
                </div>
                <RunOptionCheckbox
                  label="Angle-dependent reflectance"
                  checked={config.angle_dependent_reflectance !== false}
                  disabled={isRunning}
                  onChange={(checked) => updateConfig({ angle_dependent_reflectance: checked })}
                  status={config.angle_dependent_reflectance !== false ? 'ON' : 'OFF'}
                  help="ON이면 빛이 표면에 비스듬히 입사할수록 유효 반사율이 증가합니다. OFF이면 Material에 지정한 기본 Reflectance를 사용합니다."
                />
                <RunOptionCheckbox
                  label="Store ray paths"
                  checked={config.store_ray_paths}
                  disabled={isRunning}
                  onChange={(checked) => updateConfig({ store_ray_paths: checked })}
                  help="Receiver 도달 경로를 우선 저장합니다. 저장 한도가 차면 이후 발견된 Receiver 경로가 Blocked/Escaped 경로를 대체합니다. 끄면 3D Viewer·Ray Section View의 Ray 표시가 비활성화됩니다."
                />
                <RunOptionCheckbox
                  label="순방향 원인 진단"
                  checked={config.receiver_diagnostics ?? false}
                  disabled={isRunning}
                  onChange={(checked) => updateConfig({ receiver_diagnostics: checked })}
                  help="실제 추적 구간의 센서 면적·차폐·수용각·ROI 제외와 최종 검출을 기록합니다. 반사 구간은 중복 집계되므로 발사 Ray 수와 다릅니다. 진단은 CPU에서 수행하며 GPU 선택 시 CAD 교차 계산은 선택 장치를 유지합니다. 일반 실행보다 느릴 수 있습니다. 결과 창의 순방향 원인 진단에서 확인하세요."
                />
                {previewDiagnosticsRef && <div className="empty:hidden" ref={previewDiagnosticsRef} />}
                <label className={fieldLabelClassName}>
                  <span className="flex items-center gap-1.5">
                    Primary ray sampling
                    <HelpTooltip label="Primary ray sampling 도움말">
                      Source distribution은 Emitter의 원래 분포만 사용합니다.
                      Receiver-directed MIS는 원래 분포와 Receiver 방향 샘플을
                      편향 없이 혼합해 작은 Receiver의 유효 hit를 늘립니다.
                      현재 Lambertian·Isotropic Emitter에 적용되며 Gaussian 등
                      미지원 형식은 자동으로 Source 방식으로 실행됩니다.
                    </HelpTooltip>
                  </span>
                  <select
                    className={inputClassName}
                    aria-label="Primary ray sampling"
                    value={config.primary_sampling_strategy ?? 'source'}
                    disabled={isRunning}
                    onChange={(event) =>
                      updateConfig({
                        primary_sampling_strategy:
                          event.currentTarget.value === 'receiver_mis'
                            ? 'receiver_mis'
                            : 'source',
                      })
                    }
                  >
                    <option value="source">Source distribution (기본)</option>
                    <option value="receiver_mis">
                      Receiver-directed MIS (실험)
                    </option>
                  </select>
                </label>
                {config.primary_sampling_strategy === 'receiver_mis' ? (
                  <NumberField
                    className="grid content-start"
                    label="Receiver sample ratio"
                    value={config.receiver_importance_fraction ?? 0.5}
                    min={0.05}
                    max={0.95}
                    step={0.05}
                    disabled={isRunning}
                    onChange={(value) =>
                      updateConfig({ receiver_importance_fraction: value })
                    }
                    description="전체 primary ray 중 Receiver 방향으로 제안할 비율입니다. 기본 0.5를 권장하며, 값이 너무 높으면 간접광·차폐 경로 탐색이 부족해질 수 있습니다."
                  />
                ) : null}
                <label className={fieldLabelClassName}>
                  <span className="flex items-center gap-1.5">
                    Reflected ray sampling
                    <HelpTooltip label="Reflected ray sampling 도움말">
                      Surface distribution은 표면의 원래 반사 분포만
                      사용합니다. Receiver-directed bounce MIS는 Lambertian
                      반사점에서 원래 분포와 Receiver 방향을 편향 없이 혼합해
                      차폐 뒤 희귀 반사광 hit를 늘립니다. Specular는 원래 delta
                      경로를 유지하고 Gaussian·Mixed 표면은 정확도 보호를 위해
                      자동으로 Surface 방식으로 실행됩니다.
                    </HelpTooltip>
                  </span>
                  <select
                    className={inputClassName}
                    aria-label="Reflected ray sampling"
                    value={config.bounce_sampling_strategy ?? 'source'}
                    disabled={isRunning}
                    onChange={(event) =>
                      updateConfig({
                        bounce_sampling_strategy:
                          event.currentTarget.value === 'receiver_mis'
                            ? 'receiver_mis'
                            : 'source',
                      })
                    }
                  >
                    <option value="source">Surface distribution (기본)</option>
                    <option value="receiver_mis">
                      Receiver-directed bounce MIS (실험)
                    </option>
                  </select>
                </label>
                {config.bounce_sampling_strategy === 'receiver_mis' ? (
                  <NumberField
                    className="grid content-start"
                    label="Bounce Receiver sample ratio"
                    value={
                      config.bounce_receiver_importance_fraction ?? 0.5
                    }
                    min={0.05}
                    max={0.95}
                    step={0.05}
                    disabled={isRunning}
                    onChange={(value) =>
                      updateConfig({
                        bounce_receiver_importance_fraction: value,
                      })
                    }
                    description="Lambertian 반사 표본 중 Receiver 방향으로 제안할 비율입니다. 기본 0.5를 권장합니다."
                  />
                ) : null}
                <label className={fieldLabelClassName}>
                  <span className="flex items-center gap-1.5">
                    충돌 계산 방식
                    <HelpTooltip label="충돌 계산 방식 도움말">
                      Ray와 CAD Mesh의 충돌 후보를 찾는 전문 설정입니다. 일반
                      사용자는 자동 최적화(권장)를 사용하면 됩니다.
                      GPU 선택 시 호환되는 고속 방식이 자동 적용됩니다.
                    </HelpTooltip>
                  </span>
                  <select
                    id={accelerationStructureId}
                    className={inputClassName}
                    aria-label="Acceleration structure"
                    value={config.intersection_backend ?? 'auto'}
                    disabled={isRunning}
                    onChange={(event) =>
                      updateConfig({
                        intersection_backend:
                          event.currentTarget.value === 'brute_force'
                            ? 'brute_force'
                            : event.currentTarget.value === 'bvh'
                              ? 'bvh'
                              : 'auto',
                      })
                    }
                  >
                    <option value="auto">자동 최적화 (권장)</option>
                    <option value="bvh">고속 공간 인덱스 (BVH)</option>
                    <option
                      value="brute_force"
                      disabled={config.compute_backend === 'gpu_cuda'}
                    >
                      직접 삼각형 검사 (Brute force · CPU 전용)
                    </option>
                  </select>
                </label>
                <NumberField
                  className="grid content-start"
                  label="Random seed"
                  value={config.seed}
                  step={1}
                  disabled={isRunning}
                  onChange={(value) => updateConfig({ seed: Math.trunc(value) })}
                  description="Monte Carlo 샘플링에 쓰는 난수 시드 - 같은 값이면 항상 동일한 ray 시퀀스로 재현 가능한 결과를 얻습니다."
                />
              </div>
            </details>
          </div>
        </details>
      </section>

      <section className="space-y-2 border-t border-border pt-3">
        {enabledPreviewBlockerCount > 0 && !config.apply_preview_blockers ? <div role="alert" className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-400"><span>Blocker OFF · 활성 그룹 {enabledPreviewBlockerCount}개가 정밀해석에서 제외됩니다.</span><Button size="sm" variant="outline" disabled={isRunning} onClick={() => updateConfig({ apply_preview_blockers: true })}>Blocker 켜기</Button></div> : null}
        {viewRunError ? <div role="alert" className="text-xs text-destructive">{viewRunError}</div> : viewRunCount > 1 ? <div className="flex items-center gap-1 text-xs">{viewRunCount}각도 · 각도별 {enabledEmitterRayCount.toLocaleString()} Ray · 기본 합계 {(viewRunCount*enabledEmitterRayCount).toLocaleString()} Ray<HelpTooltip label="각도별 해석 계산량 도움말">각도별 Ray 수는 현재 활성 광원의 합입니다. 자동 수렴을 켜면 각 각도에서 추가 실행할 수 있어 실제 합계는 더 커집니다. Receiver 크기·해상도·재질·광원 설정은 유지합니다.</HelpTooltip></div> : null}
        {onOpenReceiverViewSweep ? <Button size="sm" variant="outline" onClick={onOpenReceiverViewSweep}>{receiverViewSweepRunning ? '각도별 해석 진행 보기' : '각도별 결과 보기'}</Button> : null}
        {isRunning && executionJobId ? (
          <Button
            className="w-full"
            variant="destructive"
            disabled={stopMutation.isPending || job?.phase === 'stopping'}
            onClick={() => {
              autoConvergenceActiveRef.current = false
              stopMutation.mutate({ jobId: executionJobId })
            }}
          >
            {stopMutation.isPending || job?.phase === 'stopping' ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Square />
            )}
            {job?.phase === 'stopping'
              ? 'Stopping · 부분 결과 정리 중'
              : 'Stop and analyze partial result'}
          </Button>
        ) : (
          <div
            className={
              cadCases.length >= 2 && onOpenBatchRayTracing
                ? 'grid grid-cols-2 gap-2'
                : ''
            }
          >
            <Button
              className="w-full"
              disabled={!canRun}
              title={
                batchRayTracingRunning
                  ? 'Batch Ray Tracing이 실행 중입니다.'
                  : config.compute_backend === 'gpu_cuda' && !gpuCudaReady
                    ? 'GPU 준비 상태를 확인한 뒤 실행할 수 있습니다.'
                    : undefined
              }
              onClick={() => void handleRun()}
            >
              <Play />
              {canResume ? '이어서 실행' : 'Run Ray Tracing'}
            </Button>
            {cadCases.length >= 2 && onOpenBatchRayTracing ? (
              <Button
                variant="outline"
                aria-label="Batch Run"
                disabled={singleRayTraceRun !== null}
                title={
                  singleRayTraceRun !== null
                    ? '현재 단일 Ray Tracing이 끝난 뒤 실행할 수 있습니다.'
                    : undefined
                }
                onClick={onOpenBatchRayTracing}
              >
                {batchRayTracingRunning ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <ListChecks />
                )}
                {batchRayTracingRunning
                  ? `Batch ${Math.round(batchRayTracingProgress * 100)}%`
                  : 'Batch Run'}
              </Button>
            ) : null}
          </div>
        )}
        {canResume && !isRunning ? <div className="flex items-center gap-2 text-xs">
          <span>중단 지점 보관 · {job?.processed_rays.toLocaleString()} Ray</span>
          <HelpTooltip label="중단 후 이어 실행 도움말">완료된 Ray 묶음 경계에서 난수·누적 결과·계산 상태를 메모리에 보관합니다. 같은 입력은 BVH 준비와 완료 Ray 계산을 반복하지 않고 이어갑니다. 변경한 입력으로 실행하거나 다른 해석을 시작하면 보관 상태를 해제합니다. 서버 종료와 작업 이력 정리 시에도 해제되며, 보관 중에는 계산 메모리를 유지합니다. 정밀 Ray Tracing의 현재 계산 구간을 이어갑니다. Preview의 관찰 휘도 역추적도 해당 패널에서 이어 실행할 수 있으며 경로 탐색 모드는 제외됩니다. 처음부터는 보관 상태를 버리고 새로 계산합니다.</HelpTooltip>
          <Button size="sm" variant="outline" disabled={!canRun} onClick={() => void handleRun(true)}>처음부터</Button>
        </div> : null}
        {!canResume && !isRunning && latestResult ? <div className="flex items-center gap-2 text-xs">
          {job?.result_reused_from_job_id ? <span>완료 결과 재사용</span> : null}
          <Button size="sm" variant="outline" disabled={!canRun} onClick={() => void handleRun(true)}>다시 계산</Button>
          <HelpTooltip label="다시 계산 도움말">같은 입력이면 완료 결과를 불러옵니다. 다시 계산을 선택하면 Ray 계산을 새로 실행합니다.</HelpTooltip>
        </div> : null}
        <p className="text-xs leading-4 text-muted-foreground">
          Emitter {enabledEmitterCount} · Receiver {enabledReceiverCount} ·
          Rays {enabledEmitterRayCount.toLocaleString()} · ROI{' '}
          {roiScopes.filter((scope) => scope.active).length} scope
        </p>
        {latestResult && roiScopes.some(scope => scope.active && scope.emissionOnly) &&
          latestResult.receiver_grids.some(grid => {
            const [columns, rows] = grid.resolution
            return grid.flux_lumen.some((row, y) => row.some((flux, x) =>
              flux > 0 && (x === 0 || x === columns - 1 || y === 0 || y === rows - 1)))
          }) ? <div role="status" className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">Receiver 가장자리 검출
            <HelpTooltip label="Receiver 가장자리 검출 도움말">가장자리 셀에 광량이 기록됐습니다. Heatmap에서 해당 변을 확인한 뒤 Receiver를 그 방향으로 확장하면 수광 범위를 다시 확인할 수 있습니다.</HelpTooltip>
          </div> : null}
        {latestResult && roiScopes.some((scope) => scope.active) &&
          (latestResult.metrics._roi_scope_summary as { contract?: string } | undefined)?.contract !== 'roi_source_detection_v1'
          ? <div role="alert" className="text-xs text-amber-700 dark:text-amber-400">ROI 발광·검출 제한 미확인 · 서버 업데이트 후 다시 실행하세요.</div> : null}
        {roiScopes.some(scope => scope.active && scope.emissionOnly) ? <div className="flex items-center gap-1 text-xs">Preview ROI · 발광면 절단
          <HelpTooltip label="Preview ROI 발광면 절단 도움말">해석 시 발광면을 ROI로 자릅니다. 총광속 모드는 남은 면적 비율을 적용하고 휘도·면적당 광속 모드는 입력값을 사용합니다. CAD 전체와 Receiver 수광면 전체를 사용합니다.</HelpTooltip>
        </div> : null}
        {roiScopes.some((scope) => scope.active) && !roiScopes.some(scope => scope.active && scope.emissionOnly) && (roiScopes.some((scope) => scope.active && scope.observerView) || enabledViewReceivers.length > 0) ? <div className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">시야각 ROI · 외부 형상 유지
          <HelpTooltip label="시야각 ROI 형상 유지 도움말">발광면은 ROI 안으로 자르고 Receiver는 ROI 투영 범위에서만 집계합니다. 관찰 경로에 필요한 ROI 밖 차폐물과 반사면은 유지합니다. 이 ROI가 활성화된 경우 ROI 절단을 적용하지 않으므로 작은 ROI도 전체 CAD 준비 시간이 필요합니다. Receiver는 Preview와 같은 방향의 외부 관찰 평면에 놓이지만 유한 면적 입사 광량을 측정하므로 평행 관찰의 밝기와 동일한 값은 아닙니다.</HelpTooltip>
        </div> : null}

        {job ? (
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3">
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="flex items-center gap-1.5 font-semibold">
                {job.status === 'queued' || job.status === 'running' ? (
                  <LoaderCircle className="size-3.5 animate-spin text-primary" />
                ) : (
                  <CircleDot className="size-3 text-primary" />
                )}
                {rayTracePhaseLabel(job.phase)}
              </span>
              <span>
                {job.phase === 'preparing' || job.phase === 'queued'
                  ? 'Preparing'
                  : job.phase === 'aggregating' || job.phase === 'serializing'
                    ? 'Finalizing'
                  : `${(progress * 100).toFixed(1)}%`}
              </span>
            </div>
            <div
              role="status"
              className="mt-1 min-h-4 text-xs font-medium text-foreground/85"
            >
              {job.phase_detail ?? (
                job.phase === 'preparing'
                  ? '정밀 계산 형상을 준비하고 있습니다.'
                  : job.phase === 'tracing'
                    ? 'Ray 계산을 진행하고 있습니다.'
                    : job.phase === 'aggregating'
                      ? 'Ray 계산이 끝나 Receiver와 기여도를 집계하고 있습니다.'
                      : job.phase === 'serializing'
                        ? '분석 결과와 Stored Path를 정리하고 있습니다.'
                    : rayTracePhaseLabel(job.phase)
              )}
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className={`h-full rounded-full bg-primary transition-[width] ${
                  job.phase === 'preparing' || job.phase === 'queued'
                    ? 'w-full animate-pulse opacity-65'
                    : ''
                }`}
                style={
                  job.phase === 'preparing' || job.phase === 'queued'
                    ? undefined
                    : { width: `${progress * 100}%` }
                }
              />
            </div>
            <div className="mt-2 flex justify-between text-xs text-muted-foreground">
              <span>
                {job.processed_rays.toLocaleString()} /{' '}
                {job.total_rays.toLocaleString()} rays
              </span>
              <span>
                {job.status === 'completed'
                  ? `${job.phase === 'stopped' ? 'stopped · partial result' : 'complete'} · ${formatDuration(job.elapsed_sec)}`
                  : job.phase === 'preparing' || job.phase === 'queued'
                    ? 'Geometry preparation · remaining time pending'
                    : job.phase === 'aggregating'
                      ? `Receiver·Contribution aggregation · ${formatDuration(job.elapsed_sec)} elapsed`
                      : job.phase === 'serializing'
                        ? `Result·Stored Path packaging · ${formatDuration(job.elapsed_sec)} elapsed`
                    : job.estimated_remaining_sec === null
                      ? 'Ray speed estimating…'
                      : `${formatDuration(job.estimated_remaining_sec)} left`}
              </span>
            </div>
          </div>
        ) : null}

        {latestResult ? (
          <div className="grid grid-cols-3 gap-1.5">
            {[
              ['Rays', latestResult.total_rays.toLocaleString()],
              ['Hits', latestResult.receiver_hit_count.toLocaleString()],
              ['Runtime', `${latestResult.runtime_sec.toFixed(2)}s`],
            ].map(([label, value]) => (
              <div
                key={label}
                className="rounded-lg border border-border bg-background/40 p-2 text-center"
              >
                <div className="text-xs text-muted-foreground">
                  {label}
                </div>
                <div className="mt-0.5 text-base font-semibold">
                  {value}
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {convergenceHistory.length > 0 ? (
          <details className="rounded-lg border border-border bg-muted/15 p-2" open={config.auto_convergence}>
            <summary className="cursor-pointer text-sm font-semibold">
              Convergence history · {convergenceHistory.length} run{convergenceHistory.length > 1 ? 's' : ''}
            </summary>
            <div className="mt-2 grid grid-cols-3 gap-1.5">
              <ConvergenceSparkline label="Error %" values={convergenceHistory.map((item) => Math.max(item.totalError, item.peakError))} />
              <ConvergenceSparkline label="Peak nit" values={convergenceHistory.map((item) => item.peakNit)} />
              <ConvergenceSparkline label="Flux lm" values={convergenceHistory.map((item) => item.flux)} />
            </div>
            <div className="mt-1 flex justify-between font-mono text-xs text-muted-foreground">
              <span>{convergenceHistory[0]?.rays.toLocaleString()} rays</span>
              <span>{convergenceHistory.at(-1)?.rays.toLocaleString()} rays</span>
            </div>
          </details>
        ) : null}

        {autoConvergenceStatus ? (
          <p
            role="status"
            className="rounded-lg border border-primary/25 bg-primary/5 p-2 text-xs leading-4 text-foreground"
          >
            {autoConvergenceStatus}
          </p>
        ) : null}

        {errorMessage ? (
          <p className="rounded-lg border border-destructive/30 bg-destructive/8 p-2 text-xs leading-4 text-destructive">
            {errorMessage}
          </p>
        ) : null}
      </section>

      <EmitterDialog
        open={emitterMode !== null || editingEmitter !== null}
        mode={
          editingEmitter
            ? editingEmitter.emitter_type === 'face'
              ? editingEmitter.source_component_ids?.length
                ? 'body'
                : 'face'
              : 'datum_plane'
            : emitterMode ?? 'face'
        }
        scene={scene}
        roiScopes={roiScopes}
        selectedFaceIds={selectedFaceIds}
        selectedComponentIds={selectedComponentIds}
        existingIds={emitters.map((emitter) => emitter.emitter_id)}
        existingGroupIds={emitters.flatMap((emitter) => emitter.array_group_id ? [emitter.array_group_id] : [])}
        initialEmitter={editingEmitter}
        initialEmitterGroup={editingEmitterGroup}
        onOpenChange={(open) => {
          if (!open) {
            actions.setEmitterFaceSelectionArmed(false)
            actions.setEmitterSelectionTarget('surface')
            actions.setSelectedFaceIds([])
            actions.setSelectedComponentIds([])
            setEmitterMode(null)
            setEditingEmitterGroupId(null)
            setEditingEmitterId(null)
          }
        }}
        onApply={(nextEmitters) => {
          nextEmitters.forEach((emitter) => actions.upsertEmitter(emitter))
          if (editingEmitterGroup?.length) {
            const retainedIds = new Set(nextEmitters.map((emitter) => emitter.emitter_id))
            editingEmitterGroup.forEach((emitter) => {
              if (!retainedIds.has(emitter.emitter_id)) {
                actions.removeEmitter(emitter.emitter_id)
              }
            })
          }
          actions.setSelectedFaceIds([])
          actions.setSelectedComponentIds([])
        }}
      />
      <ReceiverDialog
        open={receiverMode !== null || editingReceiver !== null}
        mode={
          editingReceiver?.view_angles
            ? 'view_angle'
            : editingReceiver?.placement_mode === 'current_view'
            ? 'current_view'
            : receiverMode ?? 'datum_plane'
        }
        scene={scene}
        cameraFrame={cameraFrame}
        existingIds={receivers.map((receiver) => receiver.receiver_id)}
        initialReceiver={editingReceiver}
        onOpenChange={(open) => {
          if (!open) {
            actions.setDatumFacePickArmed(false)
            actions.setSelectedFaceIds([])
            actions.setSelectedComponentIds([])
            setReceiverMode(null)
            setEditingReceiverId(null)
          }
        }}
        onApply={(receiver) => {
          actions.upsertReceiver(receiver)
          actions.setSelectedFaceIds([])
          actions.setSelectedComponentIds([])
        }}
      />
    </div>
  )
}
