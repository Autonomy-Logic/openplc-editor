/** The network facts of a bare-metal build that the MQTT blocks depend on. */
export interface MqttNetworkState {
  boardName: string
  /** The board can carry TCP (its Modbus server profile offers `tcp`). */
  carriesTcp: boolean
  /** The build turns the board's network on. */
  networkEnabled: boolean
}

/** The refusal of a bare-metal build using the MQTT blocks on a board with no network interface or its network off; null otherwise. */
export function mqttNetworkIssue(state: MqttNetworkState): string | null {
  if (!state.carriesTcp) return `${state.boardName} has no network interface, so it cannot run the MQTT blocks.`
  if (!state.networkEnabled) {
    return `The MQTT blocks need the network, which is off on ${state.boardName}: turn it on in the Network settings.`
  }
  return null
}
