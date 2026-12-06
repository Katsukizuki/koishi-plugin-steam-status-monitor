/** 结束卡上按本局时长给出的文案。 */

const TIPS: readonly [upperBound: number, text: string][] = [
  [5, '风扇都没转热，主人就结束了？'],
  [10, '杂鱼杂鱼~主人你就这水平？'],
  [30, '热身一下就结束了？'],
  [60, '歇会儿再来，别太累了喵！'],
  [120, '沉浸在游戏世界，时间过得飞快喵！'],
  [300, '肝到手软了喵！主人不如陪陪咱~'],
  [600, '你吃饭了吗？还是说你已经忘了吃饭这件事？'],
  [1200, '家里电费都要被你玩光了喵！'],
  [1800, '咱都要给你颁发\'不眠猫\'勋章了！'],
  [2400, '主人你还活着喵？你是不是忘了关电脑呀~'],
]

const LONGEST_TIP = '你已经和椅子合为一体，成为传说中的\'椅子精\'了喵！'

export function endGameTip(durationMin: number): string {
  for (const [upperBound, text] of TIPS) {
    if (durationMin < upperBound) return text
  }
  return LONGEST_TIP
}
