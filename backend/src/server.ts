import express, { NextFunction, Response } from 'express'
import cors from 'cors'
import cookieParser from 'cookie-parser'
import { env } from './config/env'
import authRoutes from './modules/auth/auth.routes'
import senderRoutes from './modules/senders/senders.routes'
import emailRoutes from './modules/emails/emails.routes'
import slackRoutes from './modules/slack/slack.routes'
import { ensureIndex } from './modules/search/emailIndex'
import { createBullBoard } from '@bull-board/api'
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter'
import { ExpressAdapter } from '@bull-board/express'
import { emailQueue } from './queue/emailQueue'
import { AuthRequest, requireAuth } from './middleware/auth'
import { prisma } from './config/prisma'

ensureIndex().catch(err => console.error('Search setup failed:', err.message))
const app = express()

app.use(cors({ origin: env.FRONTEND_URL, credentials: true }))
app.use(express.json({ limit: '5mb' }))
app.use(cookieParser())

// Bull Board: if ADMIN_EMAILS is set, only those users can open it
const requireAdmin = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  if (!env.ADMIN_EMAILS) return next()
  const user = await prisma.user.findUnique({
    where: { id: req.userId },
    select: { email: true }
  })
  const admins = env.ADMIN_EMAILS.split(',').map(e => e.trim().toLowerCase())
  if (user && admins.includes(user.email.toLowerCase())) return next()
  res.status(403).json({ error: 'Forbidden' })
}

const boardAdapter = new ExpressAdapter()
boardAdapter.setBasePath('/admin/queues')
createBullBoard({
  queues: [new BullMQAdapter(emailQueue)],
  serverAdapter: boardAdapter
})
app.use('/admin/queues', requireAuth, requireAdmin, boardAdapter.getRouter())

app.use('/api/senders', senderRoutes)
app.use('/api/emails', emailRoutes)
app.use('/api/slack', slackRoutes)

app.get('/health', (_req, res) => res.json({ status: 'ok' }))
app.use('/api/auth', authRoutes)

app.listen(env.PORT, () => console.log(`API on ${env.PORT}`))
