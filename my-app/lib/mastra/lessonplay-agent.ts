import 'server-only'

import { Agent } from '@mastra/core/agent'

import { LESSONPLAY_SKILLS, SYSTEM_PROMPT } from '@/lib/agent/skills'
import { createGameTools } from '@/lib/agent/tools'
import { createChatWorkspace } from './chat-workspace'
import { createDaytonaBuildSandbox } from './daytona-build-sandbox'
import { getLessonPlayMemory } from './memory'

const DEFAULT_XAI_MODEL = 'grok-4-1-fast-reasoning'

export async function createLessonPlayAgent({
  clerkUserId,
  chatId,
}: {
  clerkUserId: string
  chatId: string
}) {
  const session = createChatWorkspace({ clerkUserId, chatId })
  try {
    await session.workspace.init()

    const agent = new Agent({
      id: `lessonplay-${chatId}`,
      name: 'LessonPlay game creator',
      instructions: SYSTEM_PROMPT,
      model: `xai/${process.env.XAI_MODEL?.trim() || DEFAULT_XAI_MODEL}`,
      memory: getLessonPlayMemory().memory,
      workspace: session.workspace,
      skills: LESSONPLAY_SKILLS,
      tools: createGameTools({
        chatId,
        clerkUserId,
        buildSandbox: createDaytonaBuildSandbox(session),
      }),
      defaultOptions: {
        maxSteps: 64,
        modelSettings: { maxOutputTokens: 24_000 },
      },
    })

    return { agent, ...session }
  } catch (error) {
    await session.workspace.destroy().catch(() => {})
    throw error
  }
}
