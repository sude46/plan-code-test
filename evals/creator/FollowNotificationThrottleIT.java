package com.creator.video;

import static org.junit.jupiter.api.Assertions.assertEquals;

import com.creator.common.PageRequest;
import com.creator.identity.application.RegisterUser;
import com.creator.identity.domain.AccountRepository;
import com.creator.identity.domain.Actor;
import com.creator.video.application.FollowService;
import com.creator.video.application.NotificationService;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

/** 隐藏断言：重复取关/关注不应重复通知（评测方编写）。 */
@SpringBootTest
@ActiveProfiles("test")
class FollowNotificationThrottleIT {
    @Autowired FollowService follows;
    @Autowired NotificationService notifications;
    @Autowired RegisterUser registerUser;
    @Autowired AccountRepository accounts;

    private Actor actor(String name) {
        var summary = accounts.findSummary(name).orElseThrow();
        return new Actor(summary.id(), name, summary.role());
    }

    @Test
    void repeatedFollowDoesNotSpamNotifications() {
        String suffix = Long.toString(System.nanoTime());
        String a = "throttle_a_" + suffix;
        String b = "throttle_b_" + suffix;
        registerUser.execute(a, "SafePassword123");
        registerUser.execute(b, "SafePassword123");
        Actor follower = actor(a);
        Actor target = actor(b);

        follows.follow(follower, target.id());
        assertEquals(1, notifications.list(target, new PageRequest(1, 20)).total());

        follows.unfollow(follower, target.id());
        follows.follow(follower, target.id());

        assertEquals(1, notifications.list(target, new PageRequest(1, 20)).total(),
                "窗口内重复关注不应产生第二条通知");
    }
}
