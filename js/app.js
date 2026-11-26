import { createBoard } from './board.js'
import * as engine from './engine.js'
import { createGameSession, restoreGameSession } from './game-session.js'
import { loadKpk } from './kpk.js'
import { createLessonRunner, START_FEN } from './lesson-runner.js'
import { checkmateMet, winMaterialMet, developMet, developOutOfMoves, developProgress, developText } from './material.js'
import { mountGame } from './play-view.js'
import { createProgress, browserStorage } from './progress.js'
import { createPuzzleSession } from './puzzle-session.js'
import { mountPuzzle } from './puzzle-view.js'

const app = document.getElementById('app')
const { storage, persistent } = browserStorage()
const progress = createProgress(storage)

let curriculum = null

// 서비스워커가 알려준 상태. ready는 앱 파일 한 벌이 실제로 다 저장돼 있다는 뜻이고,
// build는 지금 돌고 있는 배포의 지문이다.
let offline = { ready: false, build: '' }

// 지금 레슨 한가운데인지. 새 배포가 준비돼도 레슨 도중에는 화면을 갈아엎지 않는다.
let inLesson = false

// 새 배포가 준비됐는데 레슨 중이라 미뤄 둔 상태.
let updatePending = false

// 지금 화면에 떠 있는 대국이나 퍼즐. 다른 화면으로 갈 때 멈춰야 떠난 화면에 수를 두지 않는다.
let activeGame = null

function closeActiveGame() {
  if (activeGame) activeGame.destroy()
  activeGame = null
}

// "엔진과 한 판"의 저장 자리. 레슨의 대결은 레슨 id를 자리로 쓴다.
const FREE_GAME = 'free'

const LEVELS = [
  { depth: 1, name: '입문', label: '입문 (가장 쉬움)' },
  { depth: 2, name: '초급', label: '초급' },
  { depth: 3, name: '중급', label: '중급 (가장 어려움)' },
]

const COLORS = [
  { color: 'w', name: '흰색', label: '흰색 · 먼저 둡니다' },
  { color: 'b', name: '검은색', label: '검은색' },
]

// 외통 퍼즐의 문제. 앱을 열 때 읽기 시작한다. 읽는 동안은 puzzlesLoading이 그 약속이다.
// 못 읽었으면 puzzles는 null: 카드는 다시 시도를 보이고, 레슨의 퍼즐 스텝은 건너뛴다.
let puzzles = null
let puzzlesLoading = null

// 목록 화면 카드의 진도 줄. 퍼즐을 다 읽으면 이 줄만 고친다.
let puzzleCardLine = null

const PUZZLE_THEMES = [
  { theme: 'mateIn1', name: '1수 외통' },
  { theme: 'mateIn2', name: '2수 외통' },
]

async function readPuzzles() {
  try {
    const files = await Promise.all(PUZZLE_THEMES.map(async ({ theme }) => {
      const response = await fetch(`./data/puzzles/${theme}.json`)
      if (!response.ok) throw new Error('HTTP ' + response.status)
      const data = await response.json()
      if (!data || !Array.isArray(data.puzzles) || data.puzzles.length === 0) throw new Error('문제가 없습니다')
      return [theme, data.puzzles]
    }))
    puzzles = Object.fromEntries(files)
  } catch (e) {
    puzzles = null
  }
}

// 읽는 중이면 그 약속을, 아니면 새로 읽기 시작한 약속을 돌려준다. 실패를 던지지 않는다.
function loadPuzzles() {
  if (!puzzlesLoading) {
    puzzlesLoading = readPuzzles().then(() => {
      puzzlesLoading = null
      paintPuzzleCard()
    })
  }
  return puzzlesLoading
}

// 킹+폰 대 킹 표(04단원 설계 §4). 엔진이 그 끝내기에서 무승부를 지키는 데 쓴다. 받지 못하면 엔진은 원래대로 두고
// 앱은 그대로 돈다(그 대결이 쉬워질 뿐이다). 실패를 던지지 않는다.
function loadKpkTable() {
  return fetch('./data/kpk.bin')
    .then((response) => (response.ok ? response.arrayBuffer() : null))
    .then((buffer) => { if (buffer) loadKpk(buffer) })
    .catch(() => {})
}

function puzzleCardText(profileId) {
  if (puzzles) {
    return PUZZLE_THEMES.map(({ theme, name }) => `${name} ${solvedCount(profileId, theme)} / ${puzzles[theme].length}`).join(' · ')
  }
  return puzzlesLoading ? '퍼즐을 불러오는 중입니다.' : '퍼즐을 불러오지 못했습니다. 다시 시도'
}

function paintPuzzleCard() {
  if (puzzleCardLine && puzzleCardLine.isConnected) puzzleCardLine.textContent = puzzleCardText(progress.getActiveProfile())
}

function themeName(theme) {
  return PUZZLE_THEMES.find((t) => t.theme === theme).name
}

// 지금 들어 있는 문제 가운데 푼 것의 수. 데이터가 바뀌어 없어진 문제는 세지 않는다.
function solvedCount(profileId, theme) {
  const solved = new Set(progress.getSolvedPuzzles(profileId, theme))
  return puzzles[theme].filter((p) => solved.has(p.id)).length
}

// from 다음부터 파일 순서로 아직 못 푼 첫 문제의 차례. 끝까지 갔으면 처음부터 찾는다(from 자신은 맨 마지막).
// 모두 풀었으면 null. from을 주지 않으면 처음부터.
function nextUnsolved(profileId, theme, from = -1) {
  const solved = new Set(progress.getSolvedPuzzles(profileId, theme))
  const list = puzzles[theme]
  for (let i = 1; i <= list.length; i++) {
    const j = (from + i) % list.length
    if (!solved.has(list[j].id)) return j
  }
  return null
}

// 이어서 둘 수 있는 "엔진과 한 판": 내가 한 수라도 두었고 아직 끝나지 않은 대국. 아니면 null.
// (검은색으로 시작만 해서 엔진의 첫 수만 있거나, 무르기로 내 수가 다 없어진 판은 "두던 대국"이 아니다.)
function playableFreeGame(profileId) {
  const record = progress.getGame(profileId, FREE_GAME)
  const session = record ? restoreGameSession(record) : null
  return session && !session.outcome() && session.canUndo() ? session : null
}

function gameLabel(depth, color) {
  const level = LEVELS.find((l) => l.depth === depth)
  const side = COLORS.find((c) => c.color === color)
  return `${level.name} · ${side.name}`
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function button(label, onClick, className) {
  const b = el('button', className || 'btn', label)
  b.addEventListener('click', onClick)
  return b
}

// 앵커를 문서에 붙였다가 지우고, blob 해제를 미룬다. 사파리는 문서 밖 앵커의
// 클릭을 무시하거나, click() 직후 해제된 blob을 저장하려다 실패하는 경우가 있다.
// 이 함수가 진도 내보내기와 손상 원본 내려받기를 둘 다 떠받치므로 안전한 쪽으로 쓴다.
function download(text, filename, mime) {
  const blob = new Blob([text], { type: mime || 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

function pickFile(onText) {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'application/json,.json'
  input.addEventListener('change', () => {
    const file = input.files && input.files[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => onText(String(reader.result))
    reader.onerror = () => onText(null)
    reader.readAsText(file)
  })
  input.click()
}

function findLesson(lessonId) {
  for (const unit of curriculum.units) {
    for (const lesson of unit.lessons) {
      if (lesson.id === lessonId) return { unit, lesson }
    }
  }
  return null
}

// 같은 순서로 바로 다음에 오는 레슨. 마지막 레슨이거나 다음 레슨의 데이터가 깨져 있으면 null.
function nextLesson(lessonId) {
  const all = curriculum.units.flatMap((unit) => unit.lessons)
  const at = all.findIndex((lesson) => lesson.id === lessonId)
  const next = at >= 0 ? all[at + 1] : null
  if (!next || !next.id || !Array.isArray(next.steps) || next.steps.length === 0) return null
  return next
}

function showError(message, detail) {
  app.replaceChildren()
  app.appendChild(el('h1', null, message))
  if (detail) app.appendChild(el('p', 'muted', detail))
  app.appendChild(button('다시 시도', () => location.reload()))
  if (curriculum) app.appendChild(button('목록으로', showUnitList, 'btn btn-quiet'))
}

function showProfilePicker() {
  if (applyPendingUpdate()) return
  closeActiveGame()
  inLesson = false
  app.replaceChildren()
  app.appendChild(el('h1', null, '누가 배우나요?'))

  if (!persistent) {
    app.appendChild(
      el('p', 'notice', '이 브라우저에서는 저장이 막혀 있어 진도가 이번 세션에만 유지됩니다.')
    )
  }

  const broken = progress.getCorruptedRaw()
  if (broken) {
    const warn = el('div', 'notice notice-warn')
    warn.appendChild(
      el('p', null, '저장된 진도를 읽을 수 없어 새로 시작합니다. 지우기 전에 원본을 내려받아 두세요.')
    )
    let downloaded = false
    warn.appendChild(
      button('원본 내려받기', () => {
        download(broken, 'chess-class-progress-broken.txt', 'text/plain')
        downloaded = true
      }, 'btn btn-quiet')
    )
    warn.appendChild(
      button('원본 지우고 닫기', () => {
        if (!downloaded && !confirm('원본을 아직 내려받지 않았습니다. 지우면 되돌릴 수 없습니다. 계속할까요?')) return
        progress.clearCorrupted()
        showProfilePicker()
      }, 'btn btn-quiet')
    )
    app.appendChild(warn)
  }

  const list = el('div', 'profile-list')
  const activeId = progress.getActiveProfile()
  for (const p of progress.listProfiles()) {
    const isActive = p.id === activeId
    list.appendChild(
      button(p.displayName + (isActive ? '  (지금 사용 중)' : ''), () => {
        progress.setActiveProfile(p.id)
        showUnitList()
      }, 'btn btn-profile' + (isActive ? ' active' : ''))
    )
  }
  app.appendChild(list)

  const input = el('input', 'text-input')
  input.type = 'text'
  input.placeholder = '이름을 넣고 추가하세요'
  input.maxLength = 20
  app.appendChild(input)

  const nameStatus = el('p', 'feedback')

  function addProfile() {
    const name = input.value.trim()
    if (!name) {
      nameStatus.className = 'feedback bad'
      nameStatus.textContent = '이름을 먼저 넣어주세요.'
      input.focus()
      return
    }
    if (progress.listProfiles().some((p) => p.displayName === name)) {
      nameStatus.className = 'feedback bad'
      nameStatus.textContent = '이미 있는 이름입니다. 다른 이름을 써주세요.'
      input.focus()
      return
    }
    const id = progress.addProfile(name)
    progress.setActiveProfile(id)
    showUnitList()
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addProfile()
  })

  app.appendChild(button('프로필 추가', addProfile))
  app.appendChild(nameStatus)
}

function showUnitList() {
  if (applyPendingUpdate()) return
  closeActiveGame()
  inLesson = false
  const profileId = progress.getActiveProfile()
  app.replaceChildren()

  const header = el('div', 'row')
  header.appendChild(el('h1', null, '체스 클래스'))
  const active = progress.listProfiles().find((p) => p.id === profileId)
  if (active) header.appendChild(el('span', 'who', active.displayName))
  header.appendChild(button('프로필 바꾸기', showProfilePicker, 'btn btn-quiet'))
  app.appendChild(header)

  app.appendChild(
    el('p', 'muted', '맥과 아이폰의 진도는 따로 저장됩니다. 기기를 옮길 때는 진도 내보내기를 쓰세요.')
  )

  const play = button('', showPlaySetup, 'btn btn-play')
  play.appendChild(el('div', null, '엔진과 한 판'))
  play.appendChild(el('div', 'muted', '난이도를 골라 컴퓨터 상대(엔진)와 처음부터 끝까지 둡니다'))
  if (playableFreeGame(profileId)) play.appendChild(el('div', 'muted', '두던 대국이 있습니다'))
  app.appendChild(play)

  // 레슨 단추가 아니어서(btn-lesson이 아니다) 레슨 수를 세는 코드와 테스트가 그대로 맞는다.
  const card = button('', () => {
    if (puzzles) {
      showPuzzleChooser()
      return
    }
    // 다시 읽는다. 다 읽었을 때 아직 이 목록 화면이면 고르기 화면으로 간다. 그사이 다른 화면을 열었으면 그대로 둔다.
    const here = app.firstElementChild
    loadPuzzles().then(() => {
      if (puzzles && app.firstElementChild === here) showPuzzleChooser()
    })
    paintPuzzleCard()
  }, 'btn btn-play')
  card.appendChild(el('div', null, '외통 퍼즐'))
  card.appendChild(el('div', 'muted', '체크메이트를 만드는 수를 찾습니다'))
  puzzleCardLine = el('div', 'muted', puzzleCardText(profileId))
  card.appendChild(puzzleCardLine)
  app.appendChild(card)

  for (const unit of curriculum.units) {
    app.appendChild(el('h2', null, unit.title))
    app.appendChild(el('p', 'muted', unit.subtitle))
    for (const lesson of unit.lessons) {
      if (!lesson.id || !Array.isArray(lesson.steps) || lesson.steps.length === 0) {
        const locked = el('div', 'btn btn-lesson locked')
        locked.textContent = '잠김  ' + (lesson.title || '이름 없는 레슨') + ' — 데이터가 손상되었습니다'
        app.appendChild(locked)
        continue
      }
      const done = progress.isLessonComplete(profileId, lesson.id)
      const label = (done ? '완료  ' : '') + lesson.title
      app.appendChild(
        button(label, () => showLesson(lesson.id), 'btn btn-lesson' + (done ? ' done' : ''))
      )
    }
  }

  const status = el('p', 'feedback')
  const tools = el('div', 'row')

  tools.appendChild(
    button('진도 내보내기', () => {
      download(progress.exportJSON(), 'chess-class-progress.json')
      status.className = 'feedback good'
      status.textContent = '진도 파일을 내보냈습니다. 다운로드 목록에 있는지 확인해 주세요.'
    }, 'btn btn-quiet')
  )

  tools.appendChild(
    button('진도 불러오기', () => {
      if (progress.listProfiles().length > 0 &&
          !confirm('불러오면 이 기기의 프로필과 진도가 파일 내용으로 완전히 바뀝니다. 계속할까요?')) {
        return
      }
      pickFile((text) => {
        if (text === null) {
          status.className = 'feedback bad'
          status.textContent = '파일을 읽지 못했습니다.'
          return
        }
        try {
          progress.importJSON(text)
        } catch (e) {
          status.className = 'feedback bad'
          status.textContent = '진도 파일 형식이 맞지 않습니다. 기존 진도는 그대로입니다.'
          return
        }
        const active = progress.getActiveProfile()
        if (active && progress.listProfiles().some((p) => p.id === active)) showUnitList()
        else showProfilePicker()
      })
    }, 'btn btn-quiet')
  )

  app.appendChild(tools)
  app.appendChild(status)

  const note = el('p', 'muted small offline-note')
  app.appendChild(note)
  renderOfflineNotes()
}

function renderOfflineNotes() {
  for (const note of document.querySelectorAll('.offline-note')) {
    note.hidden = !offline.ready
    note.textContent = '오프라인 준비 완료 — 인터넷이 없어도 열립니다. 버전 ' + offline.build
  }
}

// 새 배포로 바꿔 끼울 준비가 됐으면 화면을 새로 불러온다. 불러왔으면 true.
function applyPendingUpdate() {
  if (!updatePending) return false
  updatePending = false
  location.reload()
  return true
}

function showPlaySetup() {
  if (applyPendingUpdate()) return
  closeActiveGame()
  inLesson = false
  const profileId = progress.getActiveProfile()
  app.replaceChildren()

  const header = el('div', 'row')
  header.appendChild(button('← 목록', showUnitList, 'btn btn-quiet'))
  header.appendChild(el('h1', 'play-label', '엔진과 한 판'))
  app.appendChild(header)

  const record = progress.getGame(profileId, FREE_GAME)
  const saved = playableFreeGame(profileId)
  if (record && !saved) {
    // 끝났거나 내가 한 수도 두지 않은 대국은 "두던 대국"으로 보이지 않게 말없이 지운다(체크메이트·무승부는 그 화면에서
    // 무를 수 있었지만, 나간 뒤에는 버린다). 되살릴 수 없는 기록이면 알린다.
    const finished = restoreGameSession(record)
    progress.clearGame(profileId, FREE_GAME)
    if (!finished) app.appendChild(el('p', 'notice notice-warn', '저장된 대국을 이어갈 수 없어 새로 시작합니다.'))
  }
  if (saved) {
    // 수는 레슨에서처럼 한 쪽이 한 번 두는 것이다. 양쪽이 둔 수를 모두 센다.
    const label = `이어서 두기 — ${gameLabel(saved.depth, saved.userColor)} · 지금까지 ${saved.record().moves.length}수`
    app.appendChild(button(label, () => showFreeGame(saved), 'btn btn-next'))
  }

  let depth = 1
  let color = 'w'
  function choices(title, options, isOn, pick) {
    app.appendChild(el('h2', null, title))
    const group = el('div', 'choices')
    const buttons = options.map((option) => {
      const b = button(option.label, () => {
        pick(option)
        paint()
      }, 'btn btn-option')
      group.appendChild(b)
      return [b, option]
    })
    function paint() {
      for (const [b, option] of buttons) {
        b.classList.toggle('active', isOn(option))
        b.setAttribute('aria-pressed', String(isOn(option)))
      }
    }
    paint()
    app.appendChild(group)
  }
  choices('상대', LEVELS, (l) => l.depth === depth, (l) => { depth = l.depth })
  choices('내 색', COLORS, (c) => c.color === color, (c) => { color = c.color })

  app.appendChild(button('시작', () => {
    if (saved && !confirm('두던 대국은 사라집니다. 새로 시작할까요?')) return
    progress.clearGame(profileId, FREE_GAME)
    showFreeGame(createGameSession({ startFen: START_FEN, depth, userColor: color }))
  }, 'btn btn-start'))
}

// 저장이 안 돼도 대국은 계속된다. 다만 앱을 닫으면 이어 둘 수 없다는 것을 조용히 알린다.
function saveNotice() {
  const note = el('p', 'muted small', '이 기기에 대국을 저장하지 못했습니다. 앱을 닫으면 이어서 둘 수 없습니다.')
  note.hidden = true
  return note
}

function showFreeGame(session) {
  closeActiveGame()
  inLesson = true
  const profileId = progress.getActiveProfile()
  app.replaceChildren()

  const header = el('div', 'row')
  header.appendChild(button('← 목록', showUnitList, 'btn btn-quiet'))
  header.appendChild(el('div', 'play-label', gameLabel(session.depth, session.userColor)))
  app.appendChild(header)
  const host = el('div')
  app.appendChild(host)
  const note = saveNotice()
  app.appendChild(note)

  const save = (record) => {
    note.hidden = progress.saveGame(profileId, FREE_GAME, record)
  }
  // 처음 그릴 때는 저장하지 않는다. 시작만 누르고 나간 판이 "두던 대국"으로 남지 않게 한다.
  // 수가 놓일 때마다 onSave가 저장한다(검은색이면 엔진의 첫 수부터).
  activeGame = mountGame(host, session, {
    engine,
    onSave: save,
    endActions: [
      {
        label: '한 판 더',
        onClick: () => {
          progress.clearGame(profileId, FREE_GAME)
          showFreeGame(createGameSession({ startFen: session.startFen, depth: session.depth, userColor: session.userColor }))
        },
      },
      {
        label: '목록으로',
        onClick: () => {
          progress.clearGame(profileId, FREE_GAME)
          showUnitList()
        },
      },
    ],
  })
}

function showPuzzleChooser() {
  if (applyPendingUpdate()) return
  closeActiveGame()
  inLesson = false
  const profileId = progress.getActiveProfile()
  app.replaceChildren()

  const header = el('div', 'row')
  header.appendChild(button('← 목록', showUnitList, 'btn btn-quiet'))
  header.appendChild(el('h1', 'play-label', '외통 퍼즐'))
  app.appendChild(header)

  for (const { theme, name } of PUZZLE_THEMES) {
    const total = puzzles[theme].length
    const solved = solvedCount(profileId, theme)
    const label = solved === total ? `${name} — 모두 풀었습니다` : `${name} — ${solved} / ${total} 풀었습니다`
    app.appendChild(button(label, () => {
      // 모두 풀었으면 처음 문제부터 다시 푼다.
      const index = nextUnsolved(profileId, theme)
      showPuzzle(theme, index === null ? 0 : index)
    }, 'btn btn-next'))
  }
}

// 카드의 문제 화면. 문제 하나의 풀이 상태는 저장하지 않는다. 나갔다 오면 그 문제를 처음부터 푼다.
function showPuzzle(theme, index) {
  closeActiveGame()
  inLesson = true
  const profileId = progress.getActiveProfile()
  const list = puzzles[theme]
  const puzzle = list[index]
  app.replaceChildren()

  const header = el('div', 'row')
  header.appendChild(button('← 목록', showUnitList, 'btn btn-quiet'))
  header.appendChild(el('div', 'play-label', `${themeName(theme)} · ${index + 1} / ${list.length}`))
  app.appendChild(header)
  const host = el('div')
  app.appendChild(host)
  const note = el('p', 'muted small', '이 기기에 푼 문제를 저장하지 못했습니다.')
  note.hidden = true
  app.appendChild(note)

  activeGame = mountPuzzle(host, createPuzzleSession(puzzle, theme), {
    onSolved: () => {
      note.hidden = progress.markPuzzleSolved(profileId, theme, puzzle.id)
      // 안내는 끝 단추보다 아래에 있다. 작은 아이폰에서도 보이게 내린다.
      if (!note.hidden && note.scrollIntoView) note.scrollIntoView({ block: 'nearest' })
    },
    actions: [
      {
        label: '다음 문제',
        onClick: () => {
          const next = nextUnsolved(profileId, theme, index)
          // 모두 풀었으면(처음부터 다시 푸는 중이면) 차례대로 다음 문제, 마지막 문제 뒤에는 고르기 화면.
          if (next !== null) showPuzzle(theme, next)
          else if (index + 1 < list.length) showPuzzle(theme, index + 1)
          else showPuzzleChooser()
        },
      },
      { label: '목록으로', onClick: showUnitList },
    ],
  })
}

function showLesson(lessonId) {
  closeActiveGame()
  const found = findLesson(lessonId)
  if (!found) {
    showError('레슨을 찾을 수 없습니다', lessonId)
    return
  }

  const profileId = progress.getActiveProfile()

  let runner
  try {
    runner = createLessonRunner(found.lesson)
  } catch (e) {
    showError('이 레슨을 열 수 없습니다', `${found.lesson.title}: ${e.message}`)
    return
  }

  // 불러온 진도 파일에 숫자가 아닌 값이 들어 있어도 레슨은 처음부터 열려야 한다.
  const startAt = progress.getStepCursor(profileId, lessonId)
  if (Number.isInteger(startAt) && startAt > 0 && startAt < runner.totalSteps()) runner.goTo(startAt)

  inLesson = true
  app.replaceChildren()

  const header = el('div', 'row')
  header.appendChild(button('← 목록', showUnitList, 'btn btn-quiet'))
  const title = el('div', 'lesson-title')
  title.appendChild(el('div', null, found.lesson.title))
  const counter = el('div', 'muted small')
  title.appendChild(counter)
  header.appendChild(title)
  app.appendChild(header)

  const boardHost = el('div')
  app.appendChild(boardHost)
  const board = createBoard(boardHost)

  // 대결 스텝의 대국 화면. 그 스텝에 들어올 때 한 번 띄우고, 떠날 때 멈춘다.
  const gameHost = el('div')
  app.appendChild(gameHost)
  let sparOn = false
  // 목표가 있는 대결(win-material, checkmate, develop)이 목표를 이루지 못했다(대국이 끝났거나, develop은 수가 다 찼다).
  // '다시 두기'와 '건너뛰기'를 보인다.
  let sparFailed = false
  // 안내 칸의 "새로 시작합니다"는 첫 수가 놓이면 거둔다(목표를 이뤘다는 안내는 남긴다).
  let restartNote = false

  // 퍼즐 스텝의 문제 화면. 그 스텝에 들어올 때 첫 문제부터 띄우고, 떠날 때 멈춘다.
  const puzzleHost = el('div')
  app.appendChild(puzzleHost)
  let puzzleOn = false

  const panel = el('div', 'panel')
  app.appendChild(panel)

  const feedback = el('div', 'feedback')
  app.appendChild(feedback)

  const controls = el('div', 'row')
  app.appendChild(controls)

  // 휴대폰에서는 답한 뒤의 안내 문구와 '다음' 버튼이 화면 아래로 밀려 안 보일 수 있다.
  // 답을 처리한 직후에만 그쪽을 보여준다. 새 스텝으로 넘어갈 때는 맨 위로 돌아간다.
  function revealAnswer() {
    const target = controls.lastElementChild || feedback
    if (target.scrollIntoView) target.scrollIntoView({ block: 'nearest' })
  }

  board.onMove(({ from, to }) => {
    const result = runner.submitMove({ from, to })
    feedback.className = 'feedback ' + (result.ok ? 'good' : 'bad')
    feedback.textContent = result.message
    render()
    revealAnswer()
  })

  board.setTargetProvider((square) => runner.legalTargets(square))

  function clearFeedback() {
    feedback.textContent = ''
    feedback.className = 'feedback'
    feedback.hidden = true
    restartNote = false
  }

  function finish() {
    let saveError = null
    try {
      progress.markLessonComplete(profileId, lessonId)
      progress.setStepCursor(profileId, lessonId, 0)
    } catch (e) {
      saveError = e.message
    }
    inLesson = false
    app.replaceChildren()
    app.appendChild(el('h1', null, '레슨 완료'))
    app.appendChild(el('p', null, `${found.lesson.title} 레슨을 마쳤습니다.`))
    if (saveError) {
      app.appendChild(
        el('p', 'notice notice-warn', '다만 진도를 저장하지 못했습니다. 브라우저 저장 공간을 확인해 주세요.')
      )
    }
    const next = nextLesson(lessonId)
    if (next) {
      app.appendChild(button('다음 레슨: ' + next.title, () => showLesson(next.id), 'btn btn-next'))
      app.appendChild(button('목록으로', showUnitList, 'btn btn-quiet'))
    } else {
      app.appendChild(button('목록으로', showUnitList))
    }
  }

  // 대결의 목표를 이뤘다. 레슨의 '다음'이 나온다. reason: 'mate', 'material', 'develop', 또는 null(까닭 없이).
  // 까닭은 이룬 그 순간의 판에 대한 말이라서 그때만 말한다. over: 대국이 끝났다(그러면 이어 두라고 하지 않는다).
  function showGoalMet(reason, lead, over) {
    runner.submitGoalMet()
    sparFailed = false
    restartNote = false
    feedback.className = 'feedback good'
    if (reason === 'mate') feedback.textContent = '목표를 이뤘습니다. 체크메이트로 이겼습니다.'
    else if (reason === 'material') feedback.textContent = `목표를 이뤘습니다. 엔진이 둔 뒤에도 기물 점수로 ${lead}점 이상 앞섰습니다.`
    else if (reason === 'develop') feedback.textContent = '목표를 이뤘습니다. 나이트와 비숍을 모두 내보내고 캐슬링했습니다.'
    else if (over) feedback.textContent = '목표를 이뤘습니다. 다음으로 넘어가도 됩니다.'
    else feedback.textContent = '목표를 이뤘습니다. 이어 두어도 되고, 다음으로 넘어가도 됩니다.'
  }

  // 목표를 이루지 못했다(대국이 끝났거나 수가 다 찼다). '다시 두기'와 '건너뛰기'를 보인다(무르면 거둔다).
  function showGoalMissed() {
    sparFailed = true
    restartNote = false
    feedback.className = 'feedback bad'
    feedback.textContent = '목표를 이루지 못했습니다. 다시 두거나 건너뛸 수 있습니다.'
  }

  // 저장해 둔 대국이 이 스텝의 것이면 이어 두고, 아니면 새로 시작한다.
  function startSpar(view) {
    const record = progress.getGame(profileId, lessonId)
    let session = record ? restoreGameSession(record) : null
    if (session && (session.startFen !== view.fen || session.depth !== view.depth || session.userColor !== view.userColor)) {
      session = null // 레슨 내용이 바뀌었다
    }
    if (record && !session) {
      progress.clearGame(profileId, lessonId)
      feedback.className = 'feedback bad'
      feedback.textContent = '저장된 대국을 이어갈 수 없어 새로 시작합니다.'
      restartNote = true
    }
    if (!session) session = createGameSession({ startFen: view.fen, depth: view.depth, userColor: view.userColor })
    // 목표가 있는 대결: 기물 점수(win-material, 02단원), 체크메이트(checkmate, 04단원), 전개 마치기(develop, 05단원).
    // 점수 줄은 기물 점수와 전개 마치기에, 목표 줄은 전개 마치기에만 있다.
    const goalSpar = ['win-material', 'checkmate', 'develop'].includes(view.goal)
    // 목표를 이루지 못했는가. 저장된 기록(지금 판과 수)에서 계산한다: 대국이 끝났거나, 전개 마치기는 내 moves번째 수에
    // 엔진이 답했다(05단원 설계 §4). 그래서 무르면 다시 거짓이 되고, 다시 열어도 같다.
    const missed = () => !session.goalMet() && (session.outcome() !== null ||
      (view.goal === 'develop' && developOutOfMoves(session.game, session.userColor, view.moves)))
    if (!goalSpar) {
      if (session.reachedEnd()) runner.submitGameEnd()
    } else if (missed()) {
      showGoalMissed()
    }
    // 목표를 이룬 대국의 안내는 save()가 쓴다(아래에서 곧바로 한 번 부른다).
    const note = saveNotice()
    const save = (rec) => {
      note.hidden = progress.saveGame(profileId, lessonId, rec)
      if (restartNote && rec.moves.length > 0) clearFeedback()
      // 목표를 이룬 대국이다(다시 열었거나, 이룬 뒤 판이 바뀌었다: 수, 무르기, 기권). 까닭 없는 안내를 쓰고,
      // 대국이 끝났으면 이어 두라고 하지 않는다. 이룬 순간의 까닭은 judge가 이 뒤에 쓴다.
      if (session.goalMet()) showGoalMet(null, view.lead, session.outcome() !== null)
      // 목표를 이루지 못한 대국을 무르면(끝나기 전으로, 또는 수가 다 차기 전으로) 다시 이어 둔다. 안내와 두 단추를 거둔다.
      if (sparFailed && !missed()) {
        sparFailed = false
        clearFeedback()
        render()
      }
    }
    // 판정은 엔진의 수가 놓인 뒤와 대국이 끝났을 때만 한다(material.js, 02단원 설계 §4, 04·05단원 설계 §4).
    const judge = (engineJustMoved) => {
      if (!goalSpar || session.goalMet()) return
      let met
      if (view.goal === 'checkmate') met = checkmateMet(session.game, session.userColor)
      else if (view.goal === 'develop') met = developMet(session.game, session.userColor, view.moves, engineJustMoved)
      else met = winMaterialMet(session.game, session.userColor, view.lead, engineJustMoved)
      if (!met) {
        // 전개 마치기는 대국이 끝나지 않아도 수가 다 차면 이루지 못한다(끝난 경우는 onEnd가 본다).
        if (view.goal === 'develop' && engineJustMoved && !sparFailed && !session.outcome() && missed()) {
          showGoalMissed()
          render()
          revealAnswer() // 작은 아이폰에서는 '다시 두기'·'건너뛰기'가 화면 아래에 있다
        }
        return
      }
      session.markGoalMet()
      save(session.record())
      const outcome = session.outcome()
      const reason = outcome && outcome.kind === 'checkmate' ? 'mate' : view.goal === 'develop' ? 'develop' : 'material'
      showGoalMet(reason, view.lead)
      render()
      revealAnswer() // 작은 아이폰에서는 '다음'이 화면 아래에 있다
    }
    save(session.record())
    activeGame = mountGame(gameHost, session, {
      engine,
      intro: view.intro,
      showMaterial: view.goal === 'win-material' || view.goal === 'develop',
      goalLine: view.goal === 'develop' ? (game) => developText(developProgress(game, session.userColor), view.moves) : null,
      onSave: save,
      onEngineMove: () => judge(true),
      onEnd: () => {
        if (!goalSpar) {
          runner.submitGameEnd()
        } else {
          judge(false)
          if (!session.goalMet()) showGoalMissed()
        }
        render()
        revealAnswer() // 작은 아이폰에서는 끝났을 때 나오는 단추가 화면 아래에 있다
      },
    })
    gameHost.appendChild(note)
    sparOn = true
  }

  function stopSpar() {
    closeActiveGame()
    gameHost.replaceChildren()
    sparOn = false
  }

  // 그 스텝의 문제는 언제나 같다: 그 테마의 파일에서 레이팅이 ratingMax 이하인 문제를 파일 순서로 count개.
  // 마지막 문제를 끝내면(풀었든 정답을 보았든) 레슨의 '다음'이 나온다. 레슨에서 푼 문제도 카드의 진도에 들어간다.
  function startPuzzles(view) {
    puzzleOn = true
    if (!puzzles && puzzlesLoading) {
      // 앱을 열 때 읽기 시작한 퍼즐이 아직 오는 중이다. 다 오면, 아직 이 스텝에 있으면 다시 그린다.
      const step = runner.stepIndex()
      puzzleHost.replaceChildren(el('p', 'muted small', '퍼즐을 불러오는 중입니다.'))
      puzzlesLoading.then(() => {
        if (!puzzleOn || runner.stepIndex() !== step || !puzzleHost.isConnected) return
        puzzleOn = false
        puzzleHost.replaceChildren()
        render()
      })
      return
    }
    const list = puzzles ? puzzles[view.theme].filter((p) => p.rating <= view.ratingMax).slice(0, view.count) : []
    if (list.length === 0) {
      feedback.className = 'feedback bad'
      feedback.textContent = '퍼즐을 불러오지 못해 이 스텝을 건너뜁니다.'
      runner.submitPuzzlesDone()
      return
    }
    const show = (i) => {
      closeActiveGame()
      puzzleHost.replaceChildren()
      puzzleHost.appendChild(el('p', 'muted small puzzle-count', `문제 ${i + 1} / ${list.length}`))
      const host = el('div')
      puzzleHost.appendChild(host)
      const last = i === list.length - 1
      activeGame = mountPuzzle(host, createPuzzleSession(list[i], view.theme), {
        onSolved: () => progress.markPuzzleSolved(profileId, view.theme, list[i].id),
        onFinished: () => {
          if (!last) return
          runner.submitPuzzlesDone()
          render()
          revealAnswer() // 작은 아이폰에서는 끝났을 때 나오는 '다음'이 화면 아래에 있다
        },
        actions: last ? [] : [{
          label: '다음 문제',
          onClick: () => {
            show(i + 1)
            window.scrollTo(0, 0)
          },
        }],
      })
    }
    show(0)
  }

  function stopPuzzles() {
    closeActiveGame()
    puzzleHost.replaceChildren()
    puzzleOn = false
  }

  function render() {
    if (runner.isComplete()) {
      finish()
      return
    }

    const view = runner.current()
    counter.textContent = `${view.index + 1} / ${view.total}`

    panel.replaceChildren()
    controls.replaceChildren()

    // 대결과 퍼즐 스텝에서는 대국·퍼즐 화면이 판과 글을 다 갖고 있다. 빈 칸이 아이폰 화면 아래로 단추를 밀지 않게 숨긴다.
    const ownScreen = view.type === 'spar' || view.type === 'puzzle'
    boardHost.hidden = ownScreen
    panel.hidden = ownScreen
    let sparStarted = false
    if (view.type === 'spar') {
      if (!sparOn) {
        startSpar(view)
        sparStarted = true
      }
      feedback.hidden = !feedback.textContent
    } else if (view.type === 'puzzle') {
      if (!puzzleOn) startPuzzles(view)
      feedback.hidden = !feedback.textContent
    } else {
      feedback.hidden = false
      board.setPosition(view.fen, view.orientation)
      board.setHighlights(view.highlight)
      board.setArrows(view.arrows)
      board.setInteractive(view.type === 'guided' && !runner.canAdvance())
    }

    if (view.type === 'explain') {
      panel.appendChild(el('p', null, view.text))
    }

    if (view.type === 'guided') {
      panel.appendChild(el('p', 'prompt', view.prompt))
    }

    if (view.type === 'quiz') {
      panel.appendChild(el('p', 'prompt', view.question))
      const choices = el('div', 'choices')
      const solved = runner.canAdvance()
      view.choices.forEach((choice, i) => {
        const b = button(choice.text, () => {
          const result = runner.submitChoice(i)
          feedback.className = 'feedback ' + (result.ok ? 'good' : 'bad')
          feedback.textContent = result.why
          render()
          revealAnswer()
        }, 'btn btn-choice')
        b.disabled = solved
        choices.appendChild(b)
      })
      panel.appendChild(choices)
    }

    if (runner.canAdvance()) {
      controls.appendChild(button('다음', advance))
    } else if (view.type === 'spar' && sparFailed) {
      controls.appendChild(button('다시 두기', () => {
        stopSpar()
        progress.clearGame(profileId, lessonId)
        sparFailed = false
        clearFeedback()
        window.scrollTo(0, 0)
        render()
      }))
      controls.appendChild(button('건너뛰기', () => {
        runner.skipSpar()
        advance()
      }, 'btn btn-quiet'))
    }

    // 대결 화면은 판 아래가 길다. 처음 띄울 때(다시 열 때 포함) 레슨의 단추나 무르기·기권 줄이 화면 안에 오게 내린다.
    if (sparStarted) {
      const target = controls.lastElementChild || gameHost.querySelector('.play-controls')
      if (target && target.scrollIntoView) target.scrollIntoView({ block: 'nearest' })
    }
  }

  function advance() {
    feedback.textContent = ''
    feedback.className = 'feedback'
    sparFailed = false
    restartNote = false
    if (sparOn) {
      stopSpar()
      progress.clearGame(profileId, lessonId)
    }
    if (puzzleOn) stopPuzzles()
    try {
      runner.next()
    } catch (e) {
      showError('레슨을 이어갈 수 없습니다', `${found.lesson.title}: ${e.message}`)
      return
    }
    try {
      progress.setStepCursor(profileId, lessonId, runner.stepIndex())
    } catch (e) {
      // 저장 공간이 모자라도 레슨은 이어 간다. 완료 화면이 저장하지 못했다고 따로 알린다.
    }
    // 맨 위로 돌아간 뒤 그린다. 대결 스텝은 그리면서 단추 줄이 보이게 내린다.
    window.scrollTo(0, 0)
    render()
  }

  render()
}

async function start() {
  // 퍼즐은 레슨과 함께 읽기 시작하지만 첫 화면은 기다리지 않는다. 카드는 다 올 때까지 "불러오는 중"을 보이다가
  // 그 자리에서 바뀐다. 기다리면 느린 첫 방문에서 index.html의 10초 안전망이 멀쩡한 화면을 다시 불러온다.
  loadPuzzles()
  loadKpkTable()
  try {
    const response = await fetch('./data/curriculum.json')
    if (!response.ok) throw new Error('HTTP ' + response.status)
    curriculum = await response.json()
  } catch (e) {
    showError('레슨을 못 불러왔습니다', e.message)
    return
  }

  const active = progress.getActiveProfile()
  if (active && progress.listProfiles().some((p) => p.id === active)) showUnitList()
  else showProfilePicker()

  // 무사히 떴다. index.html의 안전망이 다음에도 한 번은 스스로 다시 불러올 수 있게 표시를 지운다.
  try {
    sessionStorage.removeItem('chessclass.bootRetry')
  } catch (e) {
    // 저장이 막힌 브라우저에서는 표시도 남지 않는다.
  }
}

start()

if ('serviceWorker' in navigator) {
  const workers = navigator.serviceWorker
  // 이 화면이 뜰 때 이미 워커가 맡고 있었는가. 그렇다면 나중에 맡는 워커가 바뀌는 것은
  // 새 배포가 자리를 잡았다는 뜻이다.
  const wasControlled = Boolean(workers.controller)

  const askStatus = (registration) => {
    const worker = registration.active
    if (!worker) return
    const channel = new MessageChannel()
    channel.port1.onmessage = (event) => {
      offline = { ready: Boolean(event.data && event.data.complete), build: String((event.data && event.data.build) || '') }
      renderOfflineNotes()
    }
    worker.postMessage({ type: 'status' }, [channel.port2])
  }

  // 등록에 실패해도 앱은 그대로 쓸 수 있다. 오프라인 지원만 빠진다.
  workers.register('./sw.js').catch(() => {})
  workers.ready.then(askStatus).catch(() => {})

  workers.addEventListener('controllerchange', () => {
    workers.ready.then(askStatus).catch(() => {})
    if (!wasControlled) return
    // 새 배포의 파일 한 벌이 다 준비됐다. 지금 화면은 옛 파일로 떠 있으므로 새로 불러온다.
    // 레슨 도중이면 끝내고 목록으로 돌아갈 때까지 미룬다.
    updatePending = true
    if (!inLesson) applyPendingUpdate()
  })

  // 홈 화면 앱은 껐다 켜지 않고 다시 꺼내 쓰는 일이 많다. 그때도 새 배포가 있는지 본다.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    workers.ready.then((registration) => registration.update()).catch(() => {})
  })
}
