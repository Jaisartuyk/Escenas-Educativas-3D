// src/app/dashboard/notas/page.tsx
// Vista "Mis Notas" — pensada para estudiantes y padres de familia.
// Dashboard interactivo por materia con tarjetas de colores, promedios,
// desglose por categoría y asistencia. Separado de la libreta imprimible.
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { redirect } from 'next/navigation'
import { ChildScopeSelector } from '@/components/family/ChildScopeSelector'
import { MisNotasClient } from '@/components/notas/MisNotasClient'
import { getLinkedChildrenForParent, getPrimaryLinkedChildForParent } from '@/lib/parents'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { filterSubjectsForInstitution } from '@/lib/subject-visibility'
import { checkStudentDebt } from '@/lib/financial-status'

export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'
export const revalidate = 0

export const metadata = { title: 'Mis Notas' }

export default async function NotasPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>> | Record<string, string | string[] | undefined>
}) {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/auth/login')

  const admin = createAdminClient()

  const { data: profile } = await admin
    .from('profiles')
    .select('id, full_name, role, institution_id, institutions(id, name)')
    .eq('id', user.id)
    .single()

  if (!profile?.institution_id) redirect('/dashboard')
  const linkedChildren = await getLinkedChildrenForParent(admin as any, user.id)
  const isParentMode = profile.role === 'parent' || linkedChildren.length > 0

  if (!['student'].includes(profile.role) && !isParentMode) {
    redirect('/dashboard')
  }

  const params = await Promise.resolve(searchParams || {})
  const requestedChildId = typeof params.child_id === 'string' ? params.child_id : undefined

  const instId = profile.institution_id
  let effectiveStudentId = user.id
  let studentDisplayName = profile.full_name || 'Estudiante'
  let selectedChildId: string | null = null

  if (isParentMode) {
    const linkedChild = await getPrimaryLinkedChildForParent(admin as any, user.id, requestedChildId)
    if (!linkedChild) {
      return (
        <div className="max-w-3xl mx-auto p-8 text-center">
          <h1 className="font-display text-3xl font-bold">Mis Notas</h1>
          <p className="text-ink3 mt-3">Tu cuenta de representante todavía no tiene un estudiante vinculado. Pide a la institución que complete ese enlace.</p>
        </div>
      )
    }
    effectiveStudentId = linkedChild.childId
    studentDisplayName = linkedChild.fullName
    selectedChildId = linkedChild.childId
  }

  const hasDebt = await checkStudentDebt(admin as any, effectiveStudentId)

  // ── Enrollment del estudiante (o hijo/a si es padre) ──────────────────────
  const { data: enrollments } = await admin
    .from('enrollments')
    .select('id, student_id, course_id, course:courses(id, name, parallel, institution_id)')
    .eq('student_id', effectiveStudentId)

  const courseIds = (enrollments || []).map((e: any) => e.course_id)
  if (courseIds.length === 0) {
    return (
      <div className="max-w-3xl mx-auto p-8 text-center">
        <h1 className="font-display text-3xl font-bold">Mis Notas</h1>
        <p className="text-ink3 mt-3">Aún no estás matriculado en un curso. Pide a tu institución que te asigne.</p>
      </div>
    )
  }

  // ── Subjects (materias) del curso con docente ─────────────────────────────
  const { data: rawSubjects } = await admin
    .from('subjects')
    .select('id, name, course_id, teacher:profiles!subjects_teacher_id_fkey(id, full_name)')
    .in('course_id', courseIds)

  const subjects = filterSubjectsForInstitution((profile as any)?.institutions?.name, rawSubjects || [])
  const subjectIds = (subjects || []).map((s: any) => s.id)

  const [
    { data: categories },
    { data: attendance },
    { data: behaviors },
    { data: scheduleConfig },
  ] = await Promise.all([
    admin.from('grade_categories').select('*').eq('institution_id', instId).order('sort_order'),
    subjectIds.length
      ? admin.from('attendance').select('student_id, subject_id, status, date').eq('student_id', effectiveStudentId).in('subject_id', subjectIds)
      : Promise.resolve({ data: [] }),
    subjectIds.length
      ? admin.from('behaviors').select('student_id, subject_id, type, description, created_at').eq('student_id', effectiveStudentId).in('subject_id', subjectIds)
      : Promise.resolve({ data: [] }),
    admin.from('schedule_configs' as any).select('parciales_count').eq('institution_id', instId).maybeSingle(),
  ])

  // Tareas de todas las materias del estudiante (sin límite de 1000)
  let assignments: any[] = []
  const chunkArray = <T,>(arr: T[], size: number): T[][] =>
    Array.from({ length: Math.ceil(arr.length / size) }, (v, i) => arr.slice(i * size, i * size + size))

  if (subjectIds.length > 0) {
    const subjectChunks = chunkArray(subjectIds, 50)
    const assignChunkResults = await Promise.all(
      subjectChunks.map(chunk =>
        fetchAllRows(async (from, to) => {
          const { data } = await admin
            .from('assignments')
            .select('id, subject_id, title, trimestre, parcial, category_id, created_at')
            .in('subject_id', chunk)
            .range(from, to)
          return data
        })
      )
    )
    assignments = assignChunkResults.flat()
  }

  // Calificaciones del estudiante sobre sus assignments
  let myGrades: any[] = []
  const assignmentIds = assignments.map((a: any) => a.id)
  if (assignmentIds.length > 0) {
    const assignmentChunks = chunkArray(assignmentIds, 50)
    const gradeResults = await Promise.all(
      assignmentChunks.map(chunk =>
        admin
          .from('grades')
          .select('assignment_id, student_id, score')
          .eq('student_id', effectiveStudentId)
          .in('assignment_id', chunk)
      )
    )
    for (const res of gradeResults) {
      if (res.data) myGrades.push(...res.data)
    }
  }

  return (
    <div className="animate-fade-in max-w-6xl mx-auto">
      {isParentMode && selectedChildId && (
        <ChildScopeSelector
          childrenOptions={linkedChildren}
          selectedChildId={selectedChildId}
          title="Notas por estudiante"
          description="Cambia el hijo para revisar sus promedios, asistencia y comportamiento en esta vista."
        />
      )}
      <MisNotasClient
        isParentView={isParentMode}
        studentName={studentDisplayName}
        hasDebt={hasDebt}
        institutionName={(profile as any).institutions?.name || ''}
        enrollments={enrollments || []}
        subjects={((subjects || []) as any[]).map((s: any) => ({
          ...s,
          teacher: Array.isArray(s.teacher) ? (s.teacher[0] || null) : s.teacher,
        }))}
        categories={categories || []}
        assignments={assignments || []}
        grades={myGrades}
        attendance={attendance || []}
        behaviors={behaviors || []}
        parcialesCount={(scheduleConfig as any)?.parciales_count || 2}
      />
    </div>
  )
}
