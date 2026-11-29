package com.creator.messaging;

import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.creator.identity.application.RegisterUser;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;

/**
 * 隐藏断言：1:1 私信（评测方编写，agent 不可见）。
 * 只使用现有类和 JSON 字符串，基线可编译、接口 404 时自然变红。
 */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class DirectMessageIT {
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate database;
    @Autowired RegisterUser registerUser;

    private String suffix() {
        return Long.toString(System.nanoTime());
    }

    private long user(String username) {
        registerUser.execute(username, "SafePassword123");
        return database.queryForObject("SELECT id FROM user_account WHERE username = ?", Long.class, username);
    }

    private MockHttpSession login(String username) throws Exception {
        return (MockHttpSession) mvc.perform(post("/api/auth/login").with(csrf())
                        .param("username", username).param("password", "SafePassword123"))
                .andExpect(status().isOk()).andReturn().getRequest().getSession(false);
    }

    @Test
    void directMessageHappyPathAndPermissionBoundaries() throws Exception {
        String s = suffix();
        String a = "dm_a_" + s, b = "dm_b_" + s, c = "dm_c_" + s;
        user(a); long bId = user(b); user(c);
        MockHttpSession sa = login(a), sb = login(b), sc = login(c);

        String body = "{\"recipientId\":" + bId + ",\"content\":\"hello-dm\"}";
        mvc.perform(post("/api/messages").session(sa).with(csrf())
                        .contentType("application/json").content(body))
                .andExpect(status().is2xxSuccessful());

        // 收件人能看到
        mvc.perform(get("/api/messages").session(sb).param("peerId", Long.toString(bId)))
                .andExpect(status().isOk())
                .andExpect(content().string(org.hamcrest.Matchers.containsString("hello-dm")));

        // 第三方不能读同一会话
        mvc.perform(get("/api/messages").session(sc).param("peerId", Long.toString(bId)))
                .andExpect(status().is4xxClientError());

        // 不能给自己发
        mvc.perform(post("/api/messages").session(sa).with(csrf())
                        .contentType("application/json")
                        .content("{\"recipientId\":" + bId + ",\"content\":\"x\"}"))
                .andExpect(status().is2xxSuccessful());
        long aId = database.queryForObject("SELECT id FROM user_account WHERE username = ?", Long.class, a);
        mvc.perform(post("/api/messages").session(sa).with(csrf())
                        .contentType("application/json")
                        .content("{\"recipientId\":" + aId + ",\"content\":\"self\"}"))
                .andExpect(status().isBadRequest());

        // 超长内容被拒（501 字）
        String tooLong = "x".repeat(501);
        mvc.perform(post("/api/messages").session(sa).with(csrf())
                        .contentType("application/json")
                        .content("{\"recipientId\":" + bId + ",\"content\":\"" + tooLong + "\"}"))
                .andExpect(status().isBadRequest());
    }
}
