/**
 * React from the browser module table and the routes and constants every part shares.
 * `require` is the factory's parameter, so this module only runs inside the
 * bundle (or runClientModules in tests), never as a plain Node import.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */

export const React = require('react')
export const h = React.createElement
export const { useCallback, useEffect, useRef, useState } = React

export const PACKAGE = 'dsh-unthrottle'
export const NS = 'unthrottle'
export const STATUS_API = '/api/unthrottle/status'
export const ACTION_API = '/api/unthrottle/action'
export const SIGNIN_API = '/api/unthrottle/signin'
export const POLL_MS = 20_000
export const HIDDEN_POLL_MS = 60_000
