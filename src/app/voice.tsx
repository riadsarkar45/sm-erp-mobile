import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, FlatList, SafeAreaView, ScrollView, StyleSheet, Switch,
  Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { io, type Socket } from 'socket.io-client';
import {
  mediaDevices, RTCPeerConnection, RTCIceCandidate, RTCSessionDescription,
  type MediaStream, type MediaStreamTrack,
} from 'react-native-webrtc';
import useAxiosPrivate from '@/hooks/baseURL/useAxiosSecureBase';
import useAxiosPublic from '@/hooks/baseURL/axiosPublicBase';
import { useAuth } from '@/hooks/auth/useAuthContext';

type Employee = { id: string | number; name: string; designation?: string; userRole?: string; isActive?: boolean };
type Participant = Employee & { status: 'invited' | 'joined' | 'declined' | 'left'; joinedAt?: number };
type IncomingCall = { callId: string; caller?: Employee; host?: Employee; participants?: Participant[] };
type Signal = { type?: string; sdp?: string; candidate?: any };
const MAX_GROUP_SIZE = 8;

export default function VoiceCallingScreen() {
  const axiosPrivate = useAxiosPrivate();
  const axiosPublic = useAxiosPublic();
  const { user, accessToken } = useAuth();
  const myId = String(user?.id ?? '');
  const socketRef = useRef<Socket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const peersRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const pendingIceRef = useRef<Map<string, any[]>>(new Map());
  const callIdRef = useRef<string | null>(null);
  const incomingIdRef = useRef<string | null>(null);
  const iceServersRef = useRef<any[]>([{ urls: ['stun:stun.l.google.com:19302'] }]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(true);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [incoming, setIncoming] = useState<IncomingCall | null>(null);
  const [callId, setCallId] = useState<string | null>(null);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [iceServers, setIceServers] = useState<any[]>([{ urls: ['stun:stun.l.google.com:19302'] }]);
  const [busy, setBusy] = useState(false);
  const [muted, setMuted] = useState(false);
  const [noiseCancellation, setNoiseCancellation] = useState(true);
  const [noiseSupported, setNoiseSupported] = useState(true);
  const [socketReady, setSocketReady] = useState(false);
  const [addingPeople, setAddingPeople] = useState(false);
  const [callStatus, setCallStatus] = useState('Ready to call');
  const [hostId, setHostId] = useState<string | null>(null);

  const updateCallId = (id: string | null) => { callIdRef.current = id; setCallId(id); };
  iceServersRef.current = iceServers;

  const cleanupMedia = useCallback(() => {
    peersRef.current.forEach((pc) => { try { pc.onicecandidate = null; pc.ontrack = null; pc.close(); } catch {} });
    peersRef.current.clear();
    pendingIceRef.current.clear();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    updateCallId(null);
    incomingIdRef.current = null;
    setHostId(null);
    setParticipants([]);
    setIncoming(null);
    setMuted(false);
    setBusy(false);
    setCallStatus('Ready to call');
  }, []);

  const getLocalMedia = useCallback(async () => {
    if (streamRef.current) return streamRef.current;
    const stream = await mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: noiseCancellation, autoGainControl: true },
      video: false,
    });
    streamRef.current = stream;
    return stream;
  }, [noiseCancellation]);

  const sendSignal = useCallback((targetId: string, signal: Signal) => {
    const socket = socketRef.current;
    const id = callIdRef.current;
    if (!socket || !id) return;
    socket.emit('voice:call:signal', { callId: id, toUserId: targetId, signal }, (result: any) => {
      if (!result?.success) console.warn('[Voice] Signal rejected:', result?.message);
    });
  }, []);

  const createPeer = useCallback((remoteId: string) => {
    const existing = peersRef.current.get(remoteId);
    if (existing) return existing;
    const pc = new RTCPeerConnection({ iceServers: iceServersRef.current });
    streamRef.current?.getTracks().forEach((track: MediaStreamTrack) => pc.addTrack(track, streamRef.current!));
    pc.onicecandidate = (event: any) => {
      if (event.candidate) sendSignal(remoteId, { type: 'candidate', candidate: event.candidate.toJSON?.() ?? event.candidate });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        peersRef.current.delete(remoteId);
      }
    };
    pc.ontrack = () => { /* Audio tracks are rendered by the native WebRTC audio session. */ };
    peersRef.current.set(remoteId, pc);
    return pc;
  }, [sendSignal]);

  const createOffer = useCallback(async (remoteId: string) => {
    if (!streamRef.current || peersRef.current.has(remoteId)) return;
    try {
      const pc = createPeer(remoteId);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sendSignal(remoteId, { type: 'offer', sdp: offer.sdp });
    } catch (error) {
      console.error('[Voice] Offer failed:', remoteId, error);
    }
  }, [createPeer, sendSignal]);

  const connectToJoinedPeers = useCallback((list: Participant[]) => {
    list.filter((p) => p.status === 'joined' && String(p.id) !== myId).forEach((p) => {
      if (Number(myId) < Number(p.id)) void createOffer(String(p.id));
    });
  }, [createOffer, myId]);

  const handleSignal = useCallback(async (payload: any) => {
    const remoteId = String(payload?.fromUserId ?? '');
    const signal: Signal = payload?.signal ?? {};
    if (!remoteId || !signal.type) return;
    try {
      const pc = createPeer(remoteId);
      if (signal.type === 'offer' && signal.sdp) {
        await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: signal.sdp }));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendSignal(remoteId, { type: 'answer', sdp: answer.sdp });
        const queued = pendingIceRef.current.get(remoteId) ?? [];
        for (const candidate of queued) await pc.addIceCandidate(new RTCIceCandidate(candidate));
        pendingIceRef.current.delete(remoteId);
      } else if (signal.type === 'answer' && signal.sdp) {
        await pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: signal.sdp }));
        const queued = pendingIceRef.current.get(remoteId) ?? [];
        for (const candidate of queued) await pc.addIceCandidate(new RTCIceCandidate(candidate));
        pendingIceRef.current.delete(remoteId);
      } else if (signal.type === 'candidate' && signal.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
        else pendingIceRef.current.set(remoteId, [...(pendingIceRef.current.get(remoteId) ?? []), signal.candidate]);
      }
    } catch (error) {
      console.error('[Voice] Signal handling failed:', remoteId, error);
    }
  }, [createPeer, sendSignal]);

  useEffect(() => {
    if (!accessToken) return;
    const baseURL = axiosPublic.defaults.baseURL;
    if (!baseURL) { Alert.alert('Calling unavailable', 'Backend URL is not configured.'); return; }
    const socket = io(baseURL, { transports: ['websocket'], auth: { accessToken }, reconnection: true, timeout: 15000 });
    socketRef.current = socket;
    socket.on('connect', () => {
      socket.emit('voice:register', (result: any) => {
        setSocketReady(Boolean(result?.success));
        if (!result?.success) console.warn('[Voice] Registration failed:', result?.message);
      });
      socket.emit('voice:config', (result: any) => {
        if (result?.success && Array.isArray(result.iceServers)) setIceServers(result.iceServers);
      });
    });
    socket.on('disconnect', () => setSocketReady(false));
    socket.on('voice:call:incoming', (data: IncomingCall) => {
      if (callIdRef.current) {
        socket.emit('voice:call:decline', { callId: data.callId });
        return;
      }
      incomingIdRef.current = data.callId;
      setIncoming(data);
    });
    socket.on('voice:call:participant-joined', (data: any) => {
      if (data?.callId !== callIdRef.current) return;
      setParticipants(data.participants ?? []);
      setCallStatus('In call');
      connectToJoinedPeers(data.participants ?? []);
    });
    socket.on('voice:call:participants-updated', (data: any) => {
      if (data?.callId === callIdRef.current) setParticipants(data.participants ?? []);
    });
    socket.on('voice:call:signal', handleSignal);
    socket.on('voice:call:participant-left', (data: any) => {
      if (data?.callId !== callIdRef.current) return;
      const pc = peersRef.current.get(String(data.userId));
      pc?.close();
      peersRef.current.delete(String(data.userId));
      setParticipants((old) => old.map((p) => String(p.id) === String(data.userId) ? { ...p, status: data.status } : p));
    });
    socket.on('voice:call:ended', (data: any) => {
      if (data?.callId !== callIdRef.current && data?.callId !== incomingIdRef.current) return;
      cleanupMedia();
      Alert.alert('Call ended', data?.reason === 'invite-cancelled' ? 'The invitation was cancelled.' : 'The voice call has ended.');
    });
    return () => {
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
      cleanupMedia();
    };
  }, [accessToken, axiosPublic, cleanupMedia, connectToJoinedPeers, handleSignal]);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const response = await axiosPrivate.get('/api/all-users');
        const raw = Array.isArray(response.data) ? response.data : response.data?.users ?? [];
        if (mounted) setEmployees(raw.filter((item: any) => String(item.id) !== myId && item.isActive !== false));
      } catch (error) {
        console.error('[Voice] Could not load employees:', error);
        if (mounted) Alert.alert('Employees unavailable', 'Could not load the employee list.');
      } finally { if (mounted) setLoadingUsers(false); }
    })();
    return () => { mounted = false; };
  }, [axiosPrivate, myId]);

  const filteredEmployees = useMemo(() => employees.filter((e) => {
    const term = search.trim().toLowerCase();
    return !term || e.name?.toLowerCase().includes(term) || e.designation?.toLowerCase().includes(term);
  }), [employees, search]);

  const toggleSelected = (id: string) => setSelected((old) => old.includes(id) ? old.filter((v) => v !== id) : [...old, id]);

  const startCall = async () => {
    if (!selected.length || !socketReady || busy) return;
    setBusy(true); setCallStatus('Requesting microphone…');
    try {
      await getLocalMedia();
      socketRef.current?.emit('voice:call:start', { participantUserIds: selected }, (result: any) => {
        if (!result?.success) {
          cleanupMedia(); Alert.alert('Could not start call', result?.message ?? 'Please try again.'); return;
        }
        updateCallId(result.callId);
        setHostId(String(result.hostId ?? myId));
        setParticipants(result.participants ?? []);
        setSelected([]);
        setCallStatus('Calling selected employees…');
        setBusy(false);
      });
    } catch (error) {
      cleanupMedia();
      Alert.alert('Microphone unavailable', error instanceof Error ? error.message : 'Please allow microphone access.');
    }
  };

  const acceptCall = async () => {
    if (!incoming || busy) return;
    setBusy(true);
    try {
      await getLocalMedia();
      const invitation = incoming;
      socketRef.current?.emit('voice:call:accept', { callId: invitation.callId }, (result: any) => {
        if (!result?.success) { cleanupMedia(); Alert.alert('Unable to join', result?.message ?? 'Invitation expired.'); return; }
        updateCallId(invitation.callId);
        incomingIdRef.current = null;
        setIncoming(null);
        setHostId(String(result.hostId ?? invitation.host?.id ?? ''));
        setParticipants(result.participants ?? invitation.participants ?? []);
        setCallStatus('Connected');
        setBusy(false);
        connectToJoinedPeers(result.participants ?? invitation.participants ?? []);
      });
    } catch (error) {
      setBusy(false);
      Alert.alert('Microphone unavailable', error instanceof Error ? error.message : 'Please allow microphone access.');
    }
  };

  const declineCall = () => {
    if (!incoming) return;
    socketRef.current?.emit('voice:call:decline', { callId: incoming.callId });
    incomingIdRef.current = null;
    setIncoming(null);
  };

  const inviteSelected = () => {
    if (!callId || !selected.length) return;
    socketRef.current?.emit('voice:call:invite', { callId, userIds: selected }, (result: any) => {
      if (!result?.success) Alert.alert('Could not add employees', result?.message ?? 'Please try again.');
      else { setParticipants(result.participants ?? []); setSelected([]); setAddingPeople(false); }
    });
  };

  const hangUp = () => {
    if (callId) socketRef.current?.emit('voice:call:end', { callId });
    cleanupMedia();
  };

  const toggleMute = () => {
    const next = !muted;
    streamRef.current?.getAudioTracks().forEach((track) => { track.enabled = !next; });
    setMuted(next);
  };

  const toggleNoiseCancellation = async (enabled: boolean) => {
    const tracks = streamRef.current?.getAudioTracks() ?? [];
    if (!tracks.length) { setNoiseCancellation(enabled); return; }
    try {
      await Promise.all(tracks.map((track: any) => track.applyConstraints({
        echoCancellation: true, noiseSuppression: enabled, autoGainControl: true,
      })));
      setNoiseCancellation(enabled);
      setNoiseSupported(true);
    } catch (error) {
      setNoiseSupported(false);
      Alert.alert('Noise control unavailable', 'This device does not expose runtime noise-suppression controls. Native echo cancellation may still remain active.');
    }
  };

  const isHost = hostId === myId;

  const renderEmployee = ({ item }: { item: Employee }) => {
    const id = String(item.id);
    const chosen = selected.includes(id);
    return (
      <TouchableOpacity style={[styles.employee, chosen && styles.employeeSelected]} onPress={() => toggleSelected(id)}>
        <View style={styles.avatar}><Text style={styles.avatarText}>{(item.name ?? '?').slice(0,1).toUpperCase()}</Text></View>
        <View style={styles.employeeInfo}><Text style={styles.employeeName}>{item.name}</Text><Text style={styles.employeeRole}>{item.designation ?? item.userRole ?? 'Employee'}</Text></View>
        <Ionicons name={chosen ? 'checkbox' : 'square-outline'} size={23} color={chosen ? '#2563EB' : '#94A3B8'} />
      </TouchableOpacity>
    );
  };

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.hero}>
          <View style={styles.heroIcon}><Ionicons name="call" size={25} color="#FFFFFF" /></View>
          <View style={{ flex: 1 }}><Text style={styles.heroTitle}>Voice Calling</Text><Text style={styles.heroSubtitle}>Private employee calls and group conversations</Text></View>
          <View style={[styles.statusDot, socketReady ? styles.online : styles.offline]} />
        </View>

        {callId ? (
          <View style={styles.callCard}>
            <Text style={styles.sectionTitle}>Live call</Text>
            <Text style={styles.callStatus}>{callStatus}</Text>
            <Text style={styles.memberCount}>{participants.filter((p) => p.status === 'joined').length} joined · {participants.filter((p) => p.status === 'invited').length} invited</Text>
            {participants.map((p) => (
              <View key={String(p.id)} style={styles.participantRow}>
                <View style={styles.smallAvatar}><Text style={styles.avatarText}>{(p.name ?? '?').slice(0,1).toUpperCase()}</Text></View>
                <View style={{ flex: 1 }}><Text style={styles.employeeName}>{p.name}{String(p.id) === myId ? ' (You)' : ''}</Text><Text style={styles.employeeRole}>{p.designation ?? 'Employee'}</Text></View>
                <Text style={styles.participantStatus}>{p.status}</Text>
              </View>
            ))}
            <View style={styles.controls}>
              <TouchableOpacity style={[styles.control, muted && styles.controlActive]} onPress={toggleMute}><Ionicons name={muted ? 'mic-off' : 'mic'} size={22} color={muted ? '#FFFFFF' : '#102B52'} /><Text style={[styles.controlText, muted && styles.controlTextActive]}>{muted ? 'Unmute' : 'Mute'}</Text></TouchableOpacity>
              <TouchableOpacity style={[styles.control, styles.endControl]} onPress={hangUp}><Ionicons name="call" size={22} color="#FFFFFF" /><Text style={styles.endText}>End call</Text></TouchableOpacity>
              {isHost && <TouchableOpacity style={styles.control} onPress={() => setAddingPeople((v) => !v)}><Ionicons name="person-add" size={22} color="#102B52" /><Text style={styles.controlText}>Add</Text></TouchableOpacity>}
            </View>
            <View style={styles.noiseRow}><View style={{ flex: 1 }}><Text style={styles.employeeName}>Background noise reduction</Text><Text style={styles.employeeRole}>Uses native microphone noise suppression</Text></View><Switch value={noiseCancellation} onValueChange={toggleNoiseCancellation} disabled={!noiseSupported} trackColor={{ true: '#2563EB' }} /></View>
            {addingPeople && isHost && <><Text style={styles.sectionTitle}>Invite more employees</Text><Text style={styles.hint}>Up to {MAX_GROUP_SIZE} people including you.</Text><TextInput value={search} onChangeText={setSearch} placeholder="Search employees…" placeholderTextColor="#94A3B8" style={styles.search} /><FlatList data={filteredEmployees} keyExtractor={(item) => String(item.id)} renderItem={renderEmployee} scrollEnabled={false} ListEmptyComponent={<Text style={styles.empty}>No employees found.</Text>} /><TouchableOpacity style={styles.primaryButton} onPress={inviteSelected} disabled={!selected.length}><Text style={styles.primaryText}>Invite {selected.length || ''} selected</Text></TouchableOpacity></>}
          </View>
        ) : (
          <View style={styles.card}>
            <View style={styles.sectionHeading}><Text style={styles.sectionTitle}>Start a call</Text><Text style={styles.counter}>{selected.length}/{MAX_GROUP_SIZE - 1}</Text></View>
            <Text style={styles.hint}>Select one employee for a private call or several for a group call.</Text>
            <TextInput value={search} onChangeText={setSearch} placeholder="Search by employee name or designation…" placeholderTextColor="#94A3B8" style={styles.search} />
            {loadingUsers ? <ActivityIndicator style={{ margin: 28 }} color="#2563EB" /> : <FlatList data={filteredEmployees} keyExtractor={(item) => String(item.id)} renderItem={renderEmployee} scrollEnabled={false} ListEmptyComponent={<Text style={styles.empty}>No employees found.</Text>} />}
            <TouchableOpacity style={[styles.primaryButton, (!selected.length || !socketReady || busy || selected.length > MAX_GROUP_SIZE - 1) && styles.disabled]} onPress={startCall} disabled={!selected.length || !socketReady || busy || selected.length > MAX_GROUP_SIZE - 1}>
              {busy ? <ActivityIndicator color="#FFFFFF" /> : <><Ionicons name="call" size={18} color="#FFFFFF" /><Text style={styles.primaryText}>Call {selected.length ? `${selected.length} employee${selected.length > 1 ? 's' : ''}` : ''}</Text></>}
            </TouchableOpacity>
            {!socketReady && <Text style={styles.warning}>Connecting to calling service…</Text>}
          </View>
        )}
      </ScrollView>

      {incoming && !callId && <View style={styles.incomingOverlay}><View style={styles.incomingCard}><View style={styles.incomingIcon}><Ionicons name="call" size={28} color="#FFFFFF" /></View><Text style={styles.incomingTitle}>Incoming voice call</Text><Text style={styles.incomingName}>{incoming.caller?.name ?? incoming.host?.name ?? 'SM ERP employee'}</Text><Text style={styles.incomingSub}>{Math.max(1, incoming.participants?.length ?? 1)} people invited</Text><View style={styles.incomingActions}><TouchableOpacity style={styles.rejectButton} onPress={declineCall}><Ionicons name="close" size={22} color="#FFFFFF" /><Text style={styles.endText}>Reject</Text></TouchableOpacity><TouchableOpacity style={styles.acceptButton} onPress={acceptCall} disabled={busy}>{busy ? <ActivityIndicator color="#FFFFFF" /> : <><Ionicons name="call" size={20} color="#FFFFFF" /><Text style={styles.endText}>Accept</Text></>}</TouchableOpacity></View></View></View>}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe:{flex:1,backgroundColor:'#F3F6FB'},content:{padding:16,paddingBottom:32,gap:14},
  hero:{backgroundColor:'#102B52',borderRadius:18,padding:18,flexDirection:'row',alignItems:'center',gap:12},
  heroIcon:{width:48,height:48,borderRadius:15,backgroundColor:'rgba(255,255,255,0.16)',alignItems:'center',justifyContent:'center'},
  heroTitle:{fontSize:19,fontWeight:'800',color:'#FFFFFF'},heroSubtitle:{fontSize:11,color:'#D7E3F2',marginTop:4},statusDot:{width:10,height:10,borderRadius:5},
  online:{backgroundColor:'#34D399'},offline:{backgroundColor:'#FBBF24'},card:{backgroundColor:'#FFFFFF',borderRadius:18,padding:16,borderWidth:1,borderColor:'#E4EAF2'},
  callCard:{backgroundColor:'#FFFFFF',borderRadius:18,padding:16,borderWidth:1,borderColor:'#D7E4F5'},sectionHeading:{flexDirection:'row',alignItems:'center',justifyContent:'space-between'},
  sectionTitle:{fontSize:16,fontWeight:'800',color:'#102B52'},counter:{fontSize:12,fontWeight:'700',color:'#2563EB'},hint:{fontSize:12,color:'#64748B',lineHeight:18,marginTop:6,marginBottom:12},
  search:{height:46,borderWidth:1,borderColor:'#DCE4EF',borderRadius:12,paddingHorizontal:13,color:'#102B52',marginBottom:10,backgroundColor:'#FBFCFE'},
  employee:{flexDirection:'row',alignItems:'center',paddingVertical:11,paddingHorizontal:8,borderBottomWidth:1,borderBottomColor:'#F0F3F7',gap:11},
  employeeSelected:{backgroundColor:'#EFF6FF',borderRadius:10},avatar:{width:39,height:39,borderRadius:13,backgroundColor:'#E7EEF9',alignItems:'center',justifyContent:'center'},
  avatarText:{fontSize:15,fontWeight:'800',color:'#1D4ED8'},employeeInfo:{flex:1},employeeName:{fontSize:13,fontWeight:'700',color:'#172B4D'},employeeRole:{fontSize:11,color:'#7B8798',marginTop:3},
  primaryButton:{height:49,backgroundColor:'#2563EB',borderRadius:13,marginTop:15,alignItems:'center',justifyContent:'center',flexDirection:'row',gap:9},
  primaryText:{fontSize:13,fontWeight:'800',color:'#FFFFFF'},disabled:{opacity:0.45},empty:{textAlign:'center',padding:24,color:'#94A3B8',fontSize:12},
  warning:{textAlign:'center',fontSize:11,color:'#B45309',marginTop:10},callStatus:{fontSize:12,color:'#64748B',marginTop:5},memberCount:{fontSize:12,fontWeight:'700',color:'#2563EB',marginTop:5,marginBottom:10},
  participantRow:{flexDirection:'row',alignItems:'center',gap:10,paddingVertical:9,borderBottomWidth:1,borderBottomColor:'#EFF2F6'},
  smallAvatar:{width:34,height:34,borderRadius:12,backgroundColor:'#E7EEF9',alignItems:'center',justifyContent:'center'},participantStatus:{fontSize:10,fontWeight:'700',color:'#64748B',textTransform:'capitalize'},
  controls:{flexDirection:'row',justifyContent:'space-between',gap:9,marginTop:16},control:{flex:1,minHeight:64,borderRadius:13,backgroundColor:'#EEF3FA',alignItems:'center',justifyContent:'center',gap:5},
  controlActive:{backgroundColor:'#102B52'},controlText:{fontSize:11,fontWeight:'700',color:'#102B52'},controlTextActive:{color:'#FFFFFF'},
  endControl:{backgroundColor:'#DC2626'},endText:{fontSize:12,fontWeight:'800',color:'#FFFFFF'},noiseRow:{marginTop:18,paddingTop:15,borderTopWidth:1,borderTopColor:'#EEF2F6',flexDirection:'row',alignItems:'center',gap:12},
  incomingOverlay:{...StyleSheet.absoluteFillObject,backgroundColor:'rgba(15,23,42,0.65)',alignItems:'center',justifyContent:'center',padding:24},
  incomingCard:{width:'100%',maxWidth:360,backgroundColor:'#FFFFFF',borderRadius:22,padding:24,alignItems:'center'},
  incomingIcon:{width:64,height:64,borderRadius:22,backgroundColor:'#2563EB',alignItems:'center',justifyContent:'center',marginBottom:15},
  incomingTitle:{fontSize:18,fontWeight:'800',color:'#102B52'},incomingName:{fontSize:15,fontWeight:'700',color:'#334155',marginTop:10},
  incomingSub:{fontSize:12,color:'#64748B',marginTop:5},incomingActions:{flexDirection:'row',gap:12,width:'100%',marginTop:24},
  rejectButton:{flex:1,height:48,borderRadius:12,backgroundColor:'#DC2626',alignItems:'center',justifyContent:'center',flexDirection:'row',gap:7},
  acceptButton:{flex:1,height:48,borderRadius:12,backgroundColor:'#16A34A',alignItems:'center',justifyContent:'center',flexDirection:'row',gap:7}
});
