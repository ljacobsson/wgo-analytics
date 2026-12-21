import AsyncStorage from '@react-native-async-storage/async-storage'
import { useState } from 'react'
import { Button, Modal, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native'
import { useWgoScreen, Wgo, WgoIgnore, WgoMask, WgoProvider, WgoTrack } from 'wgo-react-native'

// Every capture type on one screen. Copy this over a new app's App.tsx (see ../README.md#development).
// 10.0.2.2 is the host machine, seen from the Android emulator; plain http needs usesCleartextTraffic on Android.
const WRITE_KEY = 'wk_example'
const ENDPOINT = 'http://10.0.2.2:8787'
/** "Your API", for the failed-request button: any URL that answers with an error status. */
const FAILING_URL = 'https://httpbin.org/status/503'

Wgo.init({ writeKey: WRITE_KEY, endpoint: ENDPOINT, storage: AsyncStorage, environment: 'example', debug: true })

function PayButton(props: { onPress: () => void }) {
  return (
    <View style={s.box}>
      <Pressable onPress={props.onPress} style={s.btn}><Text>Pay now</Text></Pressable>
    </View>
  )
}

function Home(props: { go: () => void }) {
  const [on, setOn] = useState(false)
  const [modal, setModal] = useState(false)
  const [email, setEmail] = useState('')
  return (
    <ScrollView contentContainerStyle={s.page}>
      <PayButton onPress={() => {}} />
      <Pressable testID="settings" onPress={() => {}} style={s.btn}><Text>⚙ Settings</Text></Pressable>
      <Button title="Core button" onPress={() => {}} />
      <TouchableOpacity onPress={() => {}} style={s.btn} accessibilityLabel="Open cart"><Text>🛒</Text></TouchableOpacity>
      <TextInput placeholder="Email" value={email} onChangeText={setEmail} style={s.input} />
      <View style={s.row}><Text>Notifications</Text><Switch value={on} onValueChange={setOn} /></View>
      <WgoMask><Pressable onPress={() => {}} style={s.btn}><Text>Ada Lovelace</Text></Pressable></WgoMask>
      <WgoIgnore><Pressable onPress={() => {}} style={s.btn}><Text>Ignored</Text></Pressable></WgoIgnore>
      <WgoTrack name="checkout" priority><Pressable onPress={() => Wgo.track('checkout_started', { value: 99 })} style={s.btn}><Text>Checkout (tracked)</Text></Pressable></WgoTrack>
      <Pressable onPress={() => { fetch(FAILING_URL).catch(() => {}) }} style={s.btn}><Text>Failed request</Text></Pressable>
      <Pressable onPress={() => { try { JSON.parse('{oops') } catch (e) { Wgo.captureException(e, { orderId: 42 }) } }} style={s.btn}><Text>Caught exception</Text></Pressable>
      <Pressable onPress={() => { Promise.reject(new Error('nobody caught me')) }} style={s.btn}><Text>Unhandled rejection</Text></Pressable>
      <Pressable onPress={() => setModal(true)} style={s.btn}><Text>Open modal</Text></Pressable>
      <Pressable onPress={props.go} style={s.btn}><Text>Second screen</Text></Pressable>
      <Pressable onPress={() => { throw new Error('example crash') }} style={s.btn}><Text>Crash</Text></Pressable>
      <Modal visible={modal} onRequestClose={() => setModal(false)}>
        <View style={s.page}><Pressable onPress={() => setModal(false)} style={s.btn}><Text>Close modal</Text></Pressable></View>
      </Modal>
    </ScrollView>
  )
}

export default function App() {
  const [screen, setScreen] = useState('/home')
  useWgoScreen(screen)
  return (
    <WgoProvider>
      {screen === '/home' ? <Home go={() => setScreen('/second')} /> : (
        <View style={s.page}><Pressable onPress={() => setScreen('/home')} style={s.btn}><Text>Back</Text></Pressable></View>
      )}
    </WgoProvider>
  )
}

const s = StyleSheet.create({
  page: { padding: 24, paddingTop: 60, gap: 6 },
  box: { padding: 2 },
  btn: { padding: 10, backgroundColor: '#ddd' },
  input: { borderWidth: 1, padding: 8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
})
