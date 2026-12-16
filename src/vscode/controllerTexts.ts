// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// User-visible texts of the controller that messages.ts lacks (plain language); to be moved there.
// No `vscode` import.
import { listSome } from '../core/messages';
import type { VmForFlowResult } from '../core/types';

export const ControllerTexts = {
  // A row of the view Docker Hosts asked for an action while the setting devspaces.dockerHostsActions is Disabled.
  hostsViewReadOnly: 'The view Docker Hosts is read only: the setting devspaces.dockerHostsActions is Disabled. Choose Context Menu or Icons to use its actions.',
  hostsViewNoDestructive:
    'The view Docker Hosts does not allow actions that remove or delete something: turn on the setting devspaces.allowDestructiveActions to use them in the context menu of a row.',
  openSettings: 'Open Settings',
  // Progress titles (one notification per operation).
  stopping: (repository: string) => `Stopping ${repository}…`,
  // When the Stop has ended.
  stopped: (repository: string) => `${repository} stopped.`,
  // A Start in the window of the devspace whose container could not be read.
  containerStateUnreadable: (repository: string) => `The state of the container of ${repository} could not be read. Details are in the log.`,
  deleting: (repository: string) => `Deleting the devspace of ${repository}…`,
  rebuilding: (repository: string) => `Rebuilding ${repository}…`,
  checkingChanges: (repository: string) => `Checking ${repository} for changes…`,
  waitingForOtherWindow: (repository: string) => `Waiting until another window has finished changing ${repository}…`,
  // Messages.
  alreadyConnected: (repository: string) => `This window is connected to ${repository}.`,
  // Keep Running When Closed and Stop When Closed.
  keptRunning: (repository: string) =>
    `${repository} keeps running when no window uses it. Stop it yourself when you no longer need it.`,
  stopsWhenClosed: (repository: string) => `${repository} stops when no window uses it.`,
  keepAllRunning: 'The setting "Stop On Close" is off, so all devspaces keep running when no window uses them.',
  // Close and Keep Running.
  closeAndKeepRunningNotConnected: 'This window is not connected to a devspace.',
  // "Update All Images Now" (`engine`: describeDockerHost).
  requestingImageUpdate: (engine: string) => `Asking the Monitor on ${engine} to update the images…`,
  imagesUpdatingNow: (engine: string) => `The Monitor on ${engine} updates the images now.`,
  /** No request: a removal of Devspaces from the engine began and ended after the start of the request. */
  removedInTheMeantime: (engine: string) =>
    `Devspaces was removed from ${engine} in the meantime. No request was sent. Run "Update All Images Now" again to set up Devspaces there again.`,
  // "Remove Devspaces from This Docker Engine…" (`engine`: describeDockerHost).
  removeLooking: (engine: string) => `Looking for Devspaces on ${engine}…`,
  removeEngineNotAnswering: (engine: string) => `Devspaces cannot reach ${engine}. Nothing was removed. Start Docker there, then try again.`,
  removeListFailed: (engine: string) => `Devspaces could not list what it has on ${engine}. Nothing was removed. Details are in the log.`,
  removeCloseWindowsFirst: (engine: string, repositories: string) =>
    `Close the windows of your devspaces on ${engine} first: ${repositories}. Nothing was removed.`,
  /** A window is opening a devspace there (its pending connection file), and no window is connected to it yet. */
  removeWhileOpening: (engine: string, repositories: string) => `A devspace is being opened on ${engine}: ${repositories}. Try again after that. Nothing was removed.`,
  /**
   * `operation`: the operation that runs, for example Rebuild, on a devspace of `repository`; without `repository`, a
   * request of "Update All Images Now" in this window.
   */
  removeWhileOperation: (operation: string, repository?: string) =>
    `${repository !== undefined ? `${operation} of ${repository}` : operation} is still running. Try again after it ends. Nothing was removed.`,
  /** An operation of this window while Devspaces is being removed from an engine. */
  removalRunning: (engine: string) => `Devspaces is being removed from ${engine}. Try again after that.`,
  /**
   * A Start, a Rebuild, "Update All Images Now" or a second removal while another window removes Devspaces from the
   * engine.
   */
  removalRunningElsewhere: (engine: string) => `Devspaces is being removed from ${engine} in another window. Try again after that.`,
  removeNothingFound: (engine: string) => `Devspaces has nothing on ${engine} to remove.`,
  removeQuestion: (engine: string) => `Remove Devspaces from ${engine}?`,
  removeDetail:
    'This removes the container devspaces-monitor, the helper containers and helper images of Devspaces, and the volumes devspaces-monitor, devspaces-worker-cache and devspaces-vscode. ' +
    'Your settings and the files on this computer stay. The next Start on this engine creates them again.',
  /** The engine has devspaces that this computer does not know (EngineInventory.unknownDevspaces). */
  removeUnknownDevspaces:
    'This engine also has devspaces that this computer does not know, for example from other computers. They stay, but operations that run for them now can fail.',
  /** The engine has a Monitor that another computer keeps running, and no devspace that this computer does not know. */
  removeOtherComputer: 'Another computer also uses Devspaces on this engine. Its operations that run now can fail.',
  removeOtherAccounts: (repositories: string) => `The devspaces of GitHub accounts that are not signed in to Devspaces stay: ${repositories}.`,
  removeSignedOut: 'Your devspaces on this engine stay. To delete them too, sign in with GitHub first.',
  remove: 'Remove',
  /** `logins`: the accounts of Devspaces that own the devspaces, named when there are several. */
  removeDevspacesQuestion: (count: number, engine: string, logins: readonly string[] = []) =>
    logins.length > 1
      ? `Also delete the ${count === 1 ? 'devspace' : `${count} devspaces`} of your GitHub accounts ${listSome(logins)} on ${engine}?`
      : `Also delete your ${count === 1 ? 'devspace' : `${count} devspaces`} on ${engine}?`,
  /** `changes`: the recorded changes of the devspaces (recordedChanges), or "none". */
  removeDevspacesDetail: (changes: string) =>
    'Each one is deleted with its container and all its volumes, also the clone of the repository. Changes that you did not push are lost. ' +
    `Recorded changes: ${changes}. If you keep the devspaces, the volume devspaces-vscode stays while they use it.`,
  /** In the recorded changes: a devspace without a recorded Git state. */
  changesNotRecorded: 'not recorded',
  noChanges: 'none',
  deleteDevspacesToo: 'Delete Devspaces Too',
  keepDevspaces: 'Keep Devspaces',
  removing: (engine: string) => `Removing Devspaces from ${engine}…`,
  /** The progress detail: `item` is, for example, "the container devspaces-monitor". */
  removingItem: (item: string) => `Removing ${item}.`,
  removedFromEngine: (engine: string) => `Devspaces was removed from ${engine}.`,
  // "Remove Devspaces from This Computer…" (R-GEN-009).
  thisComputer: 'this computer',
  removeComputerQuestion: 'Remove Devspaces from this computer?',
  removeComputerEngines: (engines: readonly string[], devspaces: number) =>
    `On each Docker host of the list (${listSome(engines)}): the container devspaces-monitor, the helper containers and helper images, the volumes of Devspaces, and ${devspaces === 0 ? 'no devspace of yours' : devspaces === 1 ? 'your devspace there' : `your ${devspaces} devspaces there`}. The devspaces of other computers there stay, but their operations that run then can fail.`,
  removeComputerVm: (devspaces: number) =>
    `The VM of Devspaces with every devspace in it${devspaces > 0 ? ` (${devspaces === 1 ? 'one devspace' : `${devspaces} devspaces`} of this VS Code)` : ''}, also those of another VS Code on this computer, its images and its volumes.`,
  removeComputerVmLeftovers: 'The files that a setup of the VM of Devspaces left when it did not end.',
  removeComputerListUnreadable: 'Devspaces could not read its list of Docker hosts, so it stays on the remote hosts of the list, and so does its SSH key.',
  removeComputerKey: (hosts: readonly string[]) =>
    `The SSH key of Devspaces on this computer${hosts.length > 0 ? `, and its line in ~/.ssh/authorized_keys on ${listSome(hosts)} (not on a host where something of Devspaces stays)` : ''}.`,
  removeComputerFiles: (folder: string | undefined) =>
    `The scheduled task that starts the VM, the Docker context devspaces${folder !== undefined ? `, and the folder ${folder}` : ''}.`,
  /** `changes`: the recorded changes of the devspaces that are deleted (recordedChanges), or "none". */
  removeComputerChanges: (changes: string) =>
    `Each devspace is deleted with its container and all its volumes, also the clone of the repository. Changes that you did not push are lost. Recorded changes: ${changes}.`,
  removeComputerSignedOut: 'Your devspaces on the Docker hosts of the list stay, because no GitHub account is signed in to Devspaces. To delete them too, sign in first.',
  removeComputerElsewhere: (devspaces: string) =>
    `Your devspaces on other Docker engines stay, because these engines are not in the list of Devspaces: ${devspaces}. Remove them by hand (Uninstall in the user guide).`,
  /** After removeComputerListUnreadable: the devspaces of this computer outside of the VM. */
  removeComputerStayWithoutList: (devspaces: string) => `Your devspaces outside of the VM of Devspaces stay too: ${devspaces}. Remove them by hand (Uninstall in the user guide).`,
  removeComputerEnd: 'Then VS Code uninstalls the extension. Your settings stay. This cannot be undone.',
  removeEverything: 'Remove Everything',
  removingComputer: 'Removing Devspaces from this computer…',
  removingComputerVm: 'Removing the VM of Devspaces.',
  removingComputerKey: 'Removing the SSH key of Devspaces.',
  removingComputerFiles: 'Removing the files of Devspaces.',
  computerEngineNotAnswering: (engine: string) => `Devspaces cannot reach ${engine}, so its objects of Devspaces and your devspaces there stay.`,
  computerEngineFailed: (engine: string, detail: string) => `Devspaces could not be removed from ${engine}: ${detail}`,
  computerEngineBuildNotWaitedFor: (engine: string) =>
    `The removal from ${engine} did not wait for the end of a background build of the helper image in this window; if that build makes the image again, run the command again.`,
  /** The VM of Devspaces in the messages of "Remove Devspaces from This Computer…" (its devspaces in use). */
  theVm: 'the VM of Devspaces',
  computerVmFailed: (detail: string) => `The VM of Devspaces could not be removed: ${detail}`,
  /** `where`: "on <engine>" or "in the VM of Devspaces"; `names`: the devspaces that the question did not name. */
  computerNewDevspaces: (where: string, count: number, names: string) =>
    `${count === 1 ? 'A devspace was' : 'Devspaces were'} created ${where} after the question: ${names}. Nothing was removed there, so that no devspace is deleted without a question. Run the command again.`,
  inTheVm: 'in the VM of Devspaces',
  /** Devspaces that the question named for the delete, whose account Devspaces could not use any more during the removal. */
  computerAccountDevspacesStay: (engine: string, count: number, names: string) =>
    `${count === 1 ? 'One devspace' : `${count} devspaces`} on ${engine} stayed: ${names}. During the removal, ${count === 1 ? 'its GitHub account was' : 'their GitHub accounts were'} not signed in to Devspaces any more, or could not be read. Run the command again with the account signed in.`,
  /** An error that no part of "Remove Devspaces from This Computer…" handles: it ends the removal there. */
  computerRemovalFailed: (detail: string) => `The removal of Devspaces from this computer stopped after an error: ${detail}`,
  computerVmSetUpMeanwhile:
    'The VM of Devspaces was set up after the question, so it stays, and so do its scheduled task, the Docker context devspaces and the folder of Devspaces. Run the command again.',
  uninstallFailed: (detail: string) => `VS Code could not uninstall the extension: ${detail.replace(/\.$/, '')}. Uninstall it in the Extensions view.`,
  removedFromComputer: 'Devspaces was removed from this computer. VS Code uninstalls the extension now.',
  removalFromComputerLeft: (count: number) =>
    `Devspaces could not remove everything from this computer: ${count === 1 ? 'one thing stays' : `${count} things stay`}. The details name each one. The extension stays installed, so that you can run the command again.`,
  removalFromComputerEnded: 'The removal of Devspaces from this computer stopped before the end. The extension stays installed, so that you can run the command again.',
  uninstallAnyway: 'Uninstall Anyway',
  /** After removedFromEngine, when devspaces stay on the engine. */
  vscodeVolumeKept: 'The volume devspaces-vscode stays because devspaces still use it.',
  removalLeftItems: (count: number, engine: string) =>
    `${count} ${count === 1 ? 'item' : 'items'} of Devspaces could not be removed from ${engine}. The log names each one and the command to remove it.`,
  removalEnded: (engine: string) =>
    `The removal from ${engine} stopped before the end. The log names the commands that remove the rest.`,
  /** After the last message of the removal, when it stopped waiting for a background build (HELPER_BUILDS_STOP_WAIT_MS). */
  helperBuildNotWaitedFor:
    'The removal did not wait for the end of a background build of the helper image in this window; if that build makes the image again, run the command again.',
  /** After the last message of the removal, when the removal mark could not be written (docker-engines.json). */
  removalNotRecorded: (engine: string) =>
    `This computer could not record the removal, so its background work may set Devspaces up on ${engine} again.`,
  /** A window of a devspace that the user kept on an engine with the removal mark (Controller.workWithoutDevspaces). */
  windowOnRemovedEngine: (engine: string) =>
    `Devspaces was removed from ${engine}, so this window works without it: no background updates and no stop on close. A Start of this devspace sets Devspaces up again there.`,
  // On every engine; for the local Docker (host '') the Monitor there is named.
  closeAndKeepRunningUnreachable: (host: string, minutes: number) =>
    `${host === '' ? 'The Monitor of the local Docker' : `The Docker host ${host}`} cannot be reached. The container would stop after ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} without contact. The window stays open.`,
  /**
   * Keep Running When Closed or Stop When Closed was stored, but the Monitor of the engine could not be told at
   * once (the windows that use the devspace tell it at their next heartbeat).
   */
  keepRunningNotSent: (repository: string) =>
    `The Monitor on the Docker engine of ${repository} could not be told about this choice yet (see the Devspaces output). While no window uses ${repository}, it follows its earlier choice.`,
  // Stop, Rebuild, and Delete of a devspace that another window uses: that window closes its connection first.
  otherWindowClosesConnection: (repository: string) =>
    `${repository} is open in another window. That window closes its connection first.`,
  /**
   * The window status files could not be read, so it is not known whether another window uses the devspace; the
   * operation is refused.
   */
  otherWindowsUnknown:
    'It could not be checked whether another window uses this devspace: the window status files could not be read. Nothing was changed; see the Devspaces output.',
  /**
   * The pending connection files could not be read, so it is not known whether a window opens a devspace: the removal
   * from an engine does not start, or does not delete that devspace.
   */
  connectingWindowsUnknown:
    'It could not be checked whether a window is opening a devspace: the pending connection files could not be read. Nothing was changed; see the Devspaces output.',
  /** A pending operation (a Stop, Rebuild or Delete handed over by a window) could not be read. */
  pendingOperationsUnreadable: (cause: string) =>
    `A pending operation could not be read and was not run (${cause}). Run it again if it is still needed; see the Devspaces output.`,
  otherWindowContinues: (repository: string) =>
    `The other window of ${repository} closes its connection. The operation continues in that window.`,
  otherWindowNoAnswer: (repository: string) =>
    `The other window of ${repository} did not close its connection. Nothing was changed.`,
  alreadyDeleting: (repository: string) => `The devspace of ${repository} is being deleted in another window.`,
  // Accounts (docs/security.md "Accounts"). A named devspace of an account that Devspaces does not use: Messages.otherAccount.
  /**
   * The question of a Start when the devspace of the repository belongs to an account that Devspaces does not use
   * (rule 2 of accountChoice.ts). `login`: its login, when known.
   */
  hiddenOwnerQuestion: (repository: string, login: string | undefined) =>
    login !== undefined
      ? `The devspace of ${repository} belongs to the GitHub account ${login}, which is not signed in to Devspaces.`
      : `The devspace of ${repository} belongs to a GitHub account that is not signed in to Devspaces.`,
  /** The detail of hiddenOwnerQuestion. `other`: the account that a new devspace uses, when one can. */
  hiddenOwnerDetail: (login: string | undefined, other: string | undefined) =>
    [
      login !== undefined ? `Sign in as ${login} to open it.` : undefined,
      other !== undefined ? `A new devspace of ${other} is a separate devspace, with its own clone, container and images; the existing devspace stays.` : undefined,
    ]
      .filter((line) => line !== undefined)
      .join(' '),
  signInAs: (login: string) => `Sign In as ${login}`,
  newDevspaceAs: (login: string) => `New Devspace as ${login}`,
  /** The Quick Pick of Start with Account…. */
  startWithAccountTitle: (repository: string) => `Start ${repository} with Account`,
  startWithAccountPlaceholder: 'Select the GitHub account that the devspace uses',
  /** The description of an account in that Quick Pick: its permission, and what the Start does. */
  accountChoiceDescription: (permission: string | undefined, hasDevspace: boolean) =>
    [permission, hasDevspace ? 'opens its devspace' : 'creates a new devspace'].filter((part) => part !== undefined).join(' · '),
  /** Start with Account… on a repository that fewer than two accounts of Devspaces can access. */
  oneAccountOnly: (repository: string) => `Only one of your GitHub accounts in Devspaces can access ${repository}.`,
  /** Add GitHub Account…: the account that the user chose. */
  accountAdded: (login: string) => `Devspaces now uses the GitHub account ${login}.`,
  accountAlreadyUsed: (login: string) => `Devspaces already uses the GitHub account ${login}.`,
  /** The notification of a GitHub account of VS Code that Devspaces does not use yet (AccountOffers). */
  accountOffer: (login: string) => `The GitHub account ${login} is signed in to VS Code. Use it in Devspaces?`,
  useInDevspaces: 'Use in Devspaces',
  notNow: 'Not Now',
  signedOutConnection: (repository: string) =>
    `Nobody is signed in to GitHub. This window closes its connection to the devspace of ${repository}. Sign in with GitHub to use it again.`,
  /** The window of a devspace whose Docker pipe this window does not serve (windowPipe.ts; for example another computer). */
  dockerPipeNotServed: (containerName: string) =>
    `This window cannot reach the Docker engine of the container ${containerName}: Devspaces does not serve its Docker connection here (the log says why). The window closes its connection. Start the devspace from the Devspaces view.`,
  /**
   * The window of a devspace container on an engine with the removal mark, after the registry lost its content: the
   * labels of the container do not say which account owns it (Controller.leaveUnknownOwner).
   */
  unknownOwnerConnection: (containerName: string) =>
    `Devspaces cannot tell which GitHub account owns the container ${containerName}. This window closes its connection to it.`,
  /** The window kept its connection after it left a devspace that it must not use (for example Cancel on unsaved files). */
  stillConnected: (repository: string) =>
    `This window is still connected to the devspace of ${repository}, which it must not use. Save your files: the window closes its connection again.`,
  /** A container of an older version lacks the current setup. */
  outdatedContainerClosed: (repository: string) =>
    `The container of ${repository} was made by an older version of Devspaces and cannot be used. This window closes its connection. Start ${repository} again to make a new container.`,
  /**
   * A container that was made while the host access checks of the repository were off, and they are on now.
   */
  unrestrictedContainerClosed: (repository: string) =>
    `The container of ${repository} was made while the host access checks were off. They are on now, so it cannot be used. This window closes its connection. Start ${repository} again to make a new container with the checks.`,
  noDevspaces: 'There is no devspace yet. Start a repository to create one.',
  noRepositories: 'No repository is available. Sign in with GitHub, or refresh the list.',
  // A link to Devspaces (links.ts), for example on a website.
  invalidLink:
    'Devspaces cannot open this link. A link to Devspaces ends with /open?repository=owner/name, or for a course with /course?repository=owner/name-<username>, with the name of a GitHub repository.',
  /** `logins`: the accounts of Devspaces that GitHub was asked with, named when there are several. */
  linkRepositoryNotFound: (repository: string, logins: readonly string[] = []) =>
    logins.length > 1
      ? `GitHub does not show the repository ${repository} to your GitHub accounts ${listSome(logins)}. Check the link, or add a GitHub account that can access the repository (Add GitHub Account…).`
      : `GitHub does not show the repository ${repository} to your GitHub account. Check the link, or sign in with an account that can access the repository.`,
  /** A course link (/course): GitHub does not show the repository of the course with the login of the account. */
  courseRepositoryNotFound: (repository: string, login: string) =>
    `GitHub does not show the repository ${repository} to your GitHub account ${login}. A course link opens your own repository of the course: accept the assignment of the course first, for example in GitHub Classroom, or sign in with the GitHub account that you use for the course.`,
  /**
   * A course link with several accounts of Devspaces: GitHub shows none of the repositories of the course, one per
   * account with its login. `tried`: each repository with its login, for example `org/task-a (a), org/task-b (b)`.
   */
  courseRepositoriesNotFound: (tried: string) =>
    `GitHub does not show a repository of this course to your GitHub accounts: ${tried}. A course link opens your own repository of the course: accept the assignment of the course first, for example in GitHub Classroom, or add the GitHub account that you use for the course (Add GitHub Account…).`,
  /** The Quick Pick of a course link when the repositories of several accounts exist. */
  courseRepositoryTitle: 'Open Course Repository',
  courseRepositoryPlaceholder: 'Several of your GitHub accounts have a repository of this course. Select the one to open.',
  /** A course link whose name, with the login of the account, is no GitHub repository name (longer than 100 characters). */
  courseLinkInvalidForLogin: (logins: readonly string[]) =>
    logins.length > 1
      ? `Devspaces cannot open this course link for your GitHub accounts ${listSome(logins)}: with your logins, the names of the repositories are longer than GitHub allows.`
      : `Devspaces cannot open this course link for your GitHub account ${logins.join('')}: with your login, the name of the repository is longer than GitHub allows.`,
  linkRepositoryUnknown: (repository: string) => `GitHub could not be asked for the repository ${repository}. Open the link again later.`,
  /**
   * The log line of a link (`link`), or of the setup after the restart of Windows, that needed the VM of Devspaces
   * (`vm`: its name in the text) after the result of its setup (Controller.dockerForLink); none when this computer has no
   * setup of the VM. A failed setup has shown its error just before.
   */
  vmForFlowLog: (result: VmForFlowResult, vm: string, link: boolean): string | undefined => {
    const what = link ? 'The link' : 'The setup after the restart of Windows';
    switch (result) {
      case 'used':
        return `${what} goes on with Docker in ${vm}.`;
      case 'failed':
        return link
          ? `The link opened nothing, because Docker in ${vm} could not be set up or used. The message above says why. Open the link again when the problem is solved.`
          : `The setup after the restart of Windows stopped, because Docker in ${vm} could not be set up or used. The message above says why. Set up Docker for Devspaces again when the problem is solved.`;
      case 'cancelled':
        return link ? `The link opened nothing, because the setup of Docker in ${vm} was cancelled.` : 'The setup after the restart of Windows was cancelled.';
      case 'notUsed':
        return `${what} opened nothing now: Devspaces does not use ${vm}, and this computer has no Docker.`;
      case 'unavailable':
        return undefined;
    }
  },
  /** The modal question before a link creates a devspace of the account or of one of its organizations (button Open). */
  linkStartConfirm: (repository: string) =>
    `Open ${repository} from a link? Devspaces creates a devspace for it: it clones the repository and runs code from it (Dockerfile, Features, and commands) on your Docker engine.`,
  // Buttons.
  stop: 'Stop',
  /** The second button of the question linkStartConfirm: opens, and turns off the setting confirmOpenFromLink. */
  alwaysOpen: 'Always Open',
  /** The one button of the modal message stillConnected: the window closes its connection after it. */
  closeConnection: 'Close Connection',
  // Quick Picks.
  selectDevspaceToStop: 'Select a devspace to stop',
  selectDevspaceToKeepRunning: 'Select a devspace to keep running when closed',
  selectDevspaceToStopWhenClosed: 'Select a devspace to stop when closed',
  selectDevspaceToDelete: 'Select a devspace to delete',
  selectDevspaceToKeep: 'Select a devspace',
  selectDevspaceToRebuild: 'Select a devspace to rebuild',
  selectRepositoryForGitHub: 'Select a repository to show on GitHub',
  /** The Quick Pick of the source of a repository with several sources (sourceChoices), after a pick of the repository. */
  selectSourceTitle: 'Select Source',
  sourcePlaceholder: (repository: string) => `Select what ${repository} starts from`,
  /** The marker of a source whose devspace exists (sourceChoices). */
  devspaceExists: 'devspace exists',
} as const;
