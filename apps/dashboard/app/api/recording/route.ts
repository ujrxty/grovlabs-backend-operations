export const dynamic = "force-dynamic";

import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { isCallGridRecording } from '@/lib/recording'

/**
 * Open a CallGrid recording in the browser. CallGrid's audioUrl (api.callgrid.com/api/recordings/...)
 * needs our API key and answers 302 to a short-lived signed S3 URL. Resolve that with the key here and
 * send the browser on to S3, so <audio> and "open recording" links play without exposing the key.
 * Only CallGrid recording URLs are accepted (no open proxy).
 */
export async function GET(req: Request) {
  const session = await getServerSession(authOptions)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const url = new URL(req.url).searchParams.get('url') || ''
  if (!isCallGridRecording(url)) return NextResponse.json({ error: 'Not a CallGrid recording URL' }, { status: 400 })
  const key = process.env.CALLGRID_API_KEY
  if (!key) return NextResponse.json({ error: 'CALLGRID_API_KEY not set' }, { status: 500 })

  const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, redirect: 'manual', cache: 'no-store' })
  const location = res.headers.get('location')
  if (res.status >= 300 && res.status < 400 && location) {
    return NextResponse.redirect(location, 302)
  }
  if (!res.ok) return NextResponse.json({ error: `CallGrid returned ${res.status}` }, { status: 502 })

  // No redirect: CallGrid served the audio itself. Stream it through.
  return new NextResponse(res.body, {
    headers: {
      'Content-Type': res.headers.get('content-type') || 'audio/wav',
      'Cache-Control': 'private, no-store',
    },
  })
}
