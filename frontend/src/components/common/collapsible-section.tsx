import { useId, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'

export function CollapsibleSection({ title, count, children, help, defaultOpen = true, open: controlledOpen, onOpenChange }: {
  title: string
  count?: number
  children: ReactNode
  help?: ReactNode
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?(open: boolean): void
}) {
  const [localOpen, setOpen] = useState(defaultOpen)
  const open = controlledOpen ?? localOpen
  const id = useId()
  return <section className="rounded-lg border border-border p-2">
    <div className="flex items-center gap-1">
      <Button type="button" variant="ghost" size="sm" className={`h-7 justify-start px-1 font-semibold ${help ? '' : 'w-full'}`} aria-label={`${title} ${open ? '접기' : '펼치기'}`} aria-expanded={open} aria-controls={id} onClick={() => {
        if (controlledOpen === undefined) setOpen(!open)
        onOpenChange?.(!open)
      }}>
        {open ? <ChevronDown /> : <ChevronRight />}{title}{count !== undefined ? ` · ${count}` : ''}
      </Button>
      {help}
    </div>
    <div id={id} hidden={!open} className="space-y-2 pt-2">{children}</div>
  </section>
}
