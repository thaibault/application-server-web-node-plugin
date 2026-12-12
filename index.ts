// #!/usr/bin/env babel-node
// -*- coding: utf-8 -*-
/** @module application-server-web-node-plugin */
'use strict'
/* !
    region header
    [Project page](https://tsickert.com/application-server-web-node-plugin)

    Copyright Torben Sickert (info["~at~"]tsickert.com) 16.12.2012

    License
    -------

    This library written by Torben Sickert stands under a creative commons
    naming 4.0 international license.
    See https://creativecommons.org/licenses/by/4.0/deed.de
    endregion
*/
// region imports
import type {
    Http2ServerResponse as HTTPServerResponse,
    Http2ServerRequest as HTTPServerRequest,
    Http2Stream as HTTPStream,
    OutgoingHttpHeaders as OutgoingHTTPHeaders
} from 'http2'
import type {Socket} from 'net'
import type {PluginPromises} from 'web-node/type'

import type {
    PluginHandler, Server, ServicePromisesState, Services, ServicesState
} from './type'

import {NOOP, Logger} from 'clientnode'
// NOTE: http2 compatibility mode does work for unencrypted connections yet.
import {createServer as createHTTP1Server} from 'http'
import {createServer, createSecureServer} from 'http2'
// endregion
export const log = new Logger({name: 'web-node.application-server'})
// region plugins/classes
/**
 * Launches an application server und triggers all some pluggable hooks on an
 * event.
 */
/**
 * Appends an application server to the web node services.
 * @param state - Application state.
 * @returns Promise resolving to nothing.
 */
export const preLoadService = (state: ServicesState): Promise<void> => {
    const {
        configuration: {applicationServer: configuration},
        pluginAPI,
        services
    } = state

    /**
     * Forwards each incoming request to the "applicationServerRequest" plugin
     * hook and ends the response afterwards. A failing hook never stops the
     * server: The client gets a status code 500 if nothing has been answered
     * yet, otherwise its connection is closed.
     * @param request - Incoming request.
     * @param response - Response to write to.
     */
    const onIncomingMessage = (
        request: HTTPServerRequest, response: HTTPServerResponse
    ) => {
        void pluginAPI.callStack<ServicesState<{
            request: HTTPServerRequest
            response: HTTPServerResponse
        }>>({
            ...state,
            data: {response, request},
            hook: 'applicationServerRequest'
        })
            .then(() => response.end())
            .catch((error: unknown): void => {
                void log.error(
                    'Handling request',
                    `"${request.method} ${request.url}" failed:`,
                    error
                )

                if (!response.headersSent) {
                    response.statusCode = 500
                    response.end()
                } else if (!response.writableEnded)
                    /*
                        NOTE: An http2 response has its own stream, an http1
                        one is the only request on its connection.
                    */
                    if ((response as Partial<HTTPServerResponse>).stream)
                        response.stream.destroy()
                    else
                        (request.socket as Socket | null)?.destroy()
            })
    }

    const server: Server = {
        instance: (
            configuration.nodeServerOptions.cert &&
            configuration.nodeServerOptions.key
        ) ?
            createSecureServer(
                configuration.nodeServerOptions, onIncomingMessage
            ) :
            // NOTE: See import notice.
            (createHTTP1Server as unknown as typeof createServer)(
                onIncomingMessage
            ),
        streams: [],
        sockets: []
    }
    services.applicationServer = server

    server.instance.on(
        'connection',
        (socket: Socket): void => {
            server.sockets.push(socket)

            socket.on('close', (): Array<Socket> =>
                server.sockets.splice(server.sockets.indexOf(socket), 1)
            )
        }
    )

    server.instance.on(
        'stream',
        (stream: HTTPStream, headers: OutgoingHTTPHeaders): void => {
            server.streams.push(stream)

            pluginAPI.callStack<ServicesState<{
                headers: OutgoingHTTPHeaders
                stream: HTTPStream
            }>>({
                ...state,
                data: {headers, stream},
                hook: 'applicationServerStream'
            })
                .catch((error: unknown): void => {
                    // NOTE: A failing hook never stops the server.
                    void log.error('Handling stream failed:', error)

                    stream.destroy()
                })

            stream.on('close', (): Array<HTTPStream> =>
                server.streams.splice(server.streams.indexOf(stream), 1)
            )
        }
    )

    return Promise.resolve()
}
/**
 * Start database's child process and return a Promise which observes this
 * service.
 * @param state - Application state.
 * @param state.configuration - Applications configuration.
 * @param state.configuration.applicationServer - Server configuration.
 * @param state.services - Application services.
 * @returns A mapping to promises which correspond to the plugin specific
 * continues services.
 */
export const loadService = ({
    configuration: {applicationServer: configuration}, services
}: ServicePromisesState): Promise<null | PluginPromises> => {
    if (Object.prototype.hasOwnProperty.call(
        services, 'applicationServer'
    ))
        return new Promise<PluginPromises>((
            resolve: (value: PluginPromises) => void,
            reject: (reason: Error) => void
        ): void => {
            const {instance} = services.applicationServer
            /*
                NOTE: Listening failures (like an already used port) are
                emitted as event and not thrown.
            */
            /**
             * Rejects starting the server with given error.
             * @param error - Error which occurred while starting to listen.
             */
            const onError = (error: Error): void => {
                reject(error)
            }
            instance.once('error', onError)

            const parameters: Array<unknown> = []

            if (configuration.hostName)
                parameters.push(configuration.hostName)

            parameters.push((): void => {
                instance.off('error', onError)

                void log.info(
                    'Starting application server to listen on port',
                    `"${String(configuration.port)}".`
                )

                resolve({applicationServer: new Promise<void>(NOOP)})
            })

            try {
                instance.listen(
                    configuration.port, ...parameters as [() => void]
                )
            } catch (error) {
                // eslint-disable-next-line prefer-promise-reject-errors
                reject(error as Error)
            }
        })

    return Promise.resolve(null)
}
/**
 * Application will be closed soon.
 * @param state - Application state.
 * @param state.services - Application services.
 * @returns Promise resolving to nothing.
 */
export const shouldExit = ({services}: ServicePromisesState): Promise<void> => {
    const {applicationServer: server} =
        services as Partial<Services> as {applicationServer?: Server}

    // NOTE: The service may not have been loaded at all.
    if (!server)
        return Promise.resolve()

    return new Promise<void>((resolve: () => void) => {
        server.instance.close(() => {
            delete (services as {
                applicationServer?: Services['applicationServer']
            }).applicationServer

            resolve()
        })

        for (const connections of [server.sockets, server.streams])
            if (Array.isArray(connections))
                for (const connection of connections)
                    connection.destroy()
    })
}
// endregion

export const applicationServer = {
    preLoadService,
    loadService,
    shouldExit
} as PluginHandler
export default applicationServer
