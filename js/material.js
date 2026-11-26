// 기물 점수(02단원). 판 위 기물의 점수를 세고, 대결 화면의 점수 줄과 대결 목표 win-material을 판정한다.
// 대결 목표 checkmate(04단원)와 develop(05단원)의 판정도 여기 둔다(목표 판정은 한곳에서 한다).
// 화면은 모른다. 점수 줄 문장을 explain.js에 두지 않는 까닭: 엔진 수의 설명에는 '점' 같은 말을 쓰지 않는다는
// 검사가 걸려 있다(01단원만 배운 사람도 보는 문장이다).

export const POINTS = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 }

// 판 위 기물의 점수를 색마다 더한다. 승격한 기물은 그 기물로 센다.
export function materialOf(chess) {
  const sum = { w: 0, b: 0 }
  for (const row of chess.board()) {
    for (const piece of row) {
      if (piece) sum[piece.color] += POINTS[piece.type]
    }
  }
  return sum
}

// 대결 화면의 점수 줄. mine은 사용자의 점수, theirs는 엔진의 점수.
export function leadText(mine, theirs) {
  const head = `기물 점수 — 나 ${mine} · 엔진 ${theirs}, `
  if (mine > theirs) return `${head}${mine - theirs}점 앞섭니다`
  if (mine === theirs) return `${head}같습니다`
  return `${head}엔진이 ${theirs - mine}점 앞섭니다`
}

// 대결 목표 checkmate(04단원 설계 §4). 내 수로 체크메이트했으면 이룬다. 그 밖에 대국이 끝났으면(스테일메이트,
// 50수, 세 번 되풀이, 기물 부족, 엔진의 체크메이트) 이루지 못한다.
export function checkmateMet(chess, userColor) {
  return chess.isCheckmate() && chess.turn() !== userColor
}

// 대결 목표 win-material(설계 §4). 엔진의 수가 막 놓였을 때(engineJustMoved)와 대국이 끝났을 때 부른다.
// - 내가 체크메이트로 이기면 이룬다. 엔진이 체크메이트하면 이루지 못한다.
// - 판정은 엔진의 수 뒤에만 한다. 내가 잡은 직후의 앞섬은 엔진이 다시 잡으면 사라질 수 있다.
//   엔진의 수로 무승부가 되었어도 그 뒤 lead점 이상 앞서 있으면 이룬다.
export function winMaterialMet(chess, userColor, lead, engineJustMoved) {
  if (chess.isCheckmate()) return chess.turn() !== userColor
  if (!engineJustMoved) return false
  const sum = materialOf(chess)
  const engineColor = userColor === 'w' ? 'b' : 'w'
  return sum[userColor] - sum[engineColor] >= lead
}

// 대결 목표 develop(05단원 설계 §4): 내 수 limit수 안에 나이트 둘과 비숍 둘을 모두 처음 칸에서 내보내고 캐슬링한다.
// 나이트·비숍의 처음 칸. 그 칸에 같은 색, 같은 종류의 기물이 없으면 떠난 것으로 센다(잡혀서 없어도, 돌아와 있으면 아니다).
const DEVELOP_HOME = {
  w: [['b1', 'n'], ['g1', 'n'], ['c1', 'b'], ['f1', 'b']],
  b: [['b8', 'n'], ['g8', 'n'], ['c8', 'b'], ['f8', 'b']],
}

// 지금 판과 그 대국의 기록으로 센 진행 상태. moves: 지금까지 둔 내 수. developed: 처음 칸을 떠난 나이트·비숍(0~4).
// castled: 이 대국에서 내가 캐슬링했는가. mine, theirs: 내 기물 점수와 엔진의 기물 점수.
export function developProgress(chess, userColor) {
  const engineColor = userColor === 'w' ? 'b' : 'w'
  const mine = chess.history({ verbose: true }).filter((m) => m.color === userColor)
  const developed = DEVELOP_HOME[userColor].filter(([square, type]) => {
    const piece = chess.get(square)
    return !(piece && piece.color === userColor && piece.type === type)
  }).length
  const castled = mine.some((m) => m.flags.includes('k') || m.flags.includes('q'))
  const sum = materialOf(chess)
  return { moves: mine.length, developed, castled, mine: sum[userColor], theirs: sum[engineColor] }
}

// 엔진의 수가 막 놓였을 때(engineJustMoved)와 대국이 끝났을 때 부른다.
// - 내가 체크메이트로 이기면 이룬다. 엔진이 체크메이트하면 이루지 못한다.
// - 판정은 엔진의 수 뒤에만 한다(내가 잡은 직후나 기물을 내준 직후의 상태로 판정하지 않는다).
export function developMet(chess, userColor, limit, engineJustMoved) {
  if (chess.isCheckmate()) return chess.turn() !== userColor
  if (!engineJustMoved) return false
  const p = developProgress(chess, userColor)
  return p.moves <= limit && p.developed === 4 && p.castled && p.mine >= p.theirs
}

// 수가 다 찼는가: 내 limit번째 수에 엔진이 답했다(그 뒤로 내가 더 두었어도 참). 목표를 이루지 못했으면 '못 이룸'이다.
// 대국이 끝나서 못 이룬 경우는 앱이 따로 본다.
export function developOutOfMoves(chess, userColor, limit) {
  const history = chess.history({ verbose: true })
  const mine = history.filter((m) => m.color === userColor).length
  if (mine > limit) return true
  return mine === limit && history.length > 0 && history[history.length - 1].color !== userColor
}

// 대결 화면의 목표 줄.
export function developText(progress, limit) {
  return `내 수 ${progress.moves} / ${limit} · 전개 ${progress.developed} / 4 · 캐슬링 ${progress.castled ? '했음' : '아직'}`
}
